// Read-only agent facade. Never pass through arbitrary routes, search operators or raw responses.
const id = /^[a-z0-9]{26}$/;
const username = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const actions = new Set(['me', 'channels/search', 'people/search', 'search', 'recent', 'thread', 'context']);
const windowMs = 15 * 60 * 1000;

class AgentError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function check(ok, message = 'invalid request', status = 400) {
    if (!ok) throw new AgentError(status, message);
}

function text(value, max = 160) {
    check(typeof value === 'string' && value.trim() && value.length <= max);
    return value.trim();
}

function user(value) {
    const name = text(value, 65).replace(/^@/, '');
    check(username.test(name), 'invalid username');
    return name;
}

function searchTerms(input) {
    const query = text(input.query);
    check(/[\p{L}\p{N}]/u.test(query) && !/[:*\r\n]/.test(query), 'use plain keywords, not search operators');
    const terms = [query];
    if (input.from !== undefined) terms.push(`from:${user(input.from)}`);
    for (const key of ['after', 'before']) {
        if (input[key] === undefined) continue;
        const date = text(input[key], 10);
        check(/^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date), 'invalid date');
        terms.push(`${key}:${date}`);
    }
    return terms.join(' ');
}

function ordered(list) {
    return list.order.map((key) => list.posts[key]).filter(Boolean);
}

export function createAgent({target, session, readBody, audit}) {
    // Optional operator-pinned mode: only the signed-in user's own search hits, no other reads.
    const pinned = process.env.MM_AGENT_SELF_SEARCH_CHANNELS?.split(',');
    if (pinned && (pinned.length > 3 || !pinned.every((value) => id.test(value)))) {
        throw new Error('MM_AGENT_SELF_SEARCH_CHANNELS requires 1-3 comma-separated channel IDs');
    }
    // Shared across CLI processes. No client-supplied task id or reset endpoint.
    let scope;
    return function serveAgent(req, res, path) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        const action = path.slice('/__agent/'.length);
        const auth = session();
        let channelId;
        function reply(status, data) {
            audit(actions.has(action) ? action : 'unknown', channelId, status);
            res.writeHead(status).end(JSON.stringify(data));
        }
        if (req.method !== 'POST' || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined ||
            req.headers['x-matterless-agent'] !== '1' || req.headers['content-type'] !== 'application/json') {
            return reply(403, {error: 'CLI requests only'});
        }
        if (!actions.has(action)) return reply(404, {error: 'unknown operation'});
        if (!auth) return reply(401, {error: 'sign in to matterless'});

        async function api(route, body) {
            check(session() === auth, 'session changed', 401);
            const response = await fetch(new URL(`/api/v4/${route}`, target), {
                method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
                headers: {Authorization: `Bearer ${auth.MMAUTHTOKEN}`, 'Content-Type': 'application/json'},
                body: body && JSON.stringify(body),
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new AgentError(response.status, `Mattermost HTTP ${response.status}`);
            }
            const result = await response.json();
            check(session() === auth, 'session changed', 401);
            return result;
        }

        async function catalog() {
            const channels = await api('users/me/channels');
            const teams = new Map((await api('users/me/teams')).map((t) => [t.id, t.name]));
            return channels.filter((c) => !c.delete_at && id.test(c.id)).map((c) => ({
                id: c.id, type: c.type, name: c.name, title: c.display_name, team: teams.get(c.team_id), teamId: c.team_id,
            }));
        }

        async function resolve(input) {
            check((input.dm === undefined) !== (input.channel === undefined), 'specify one channel or DM');
            const channels = await catalog();
            if (input.dm !== undefined) {
                const person = await api(`users/username/${user(input.dm)}`);
                const name = [auth.MMUSERID, person.id].sort().join('__');
                const dm = channels.find((c) => c.type === 'D' && c.name === name);
                check(dm && username.test(person.username), 'no existing DM', 404);
                return {...dm, filter: `@${person.username}`};
            }
            let ref = text(input.channel, 512);
            if (/^https?:\/\//.test(ref)) {
                const url = URL.canParse(ref) && new URL(ref);
                const match = url && url.pathname.match(/^\/([^/]+)\/channels\/([^/]+)\/?$/);
                check(match && url.origin === target.origin, 'invalid channel link');
                ref = `${match[1]}/${match[2]}`;
            }
            const matches = channels.filter((c) => c.type !== 'D' && (c.id === ref || c.name === ref || (c.team && `${c.team}/${c.name}` === ref)));
            check(matches.length, 'channel not found', 404);
            check(matches.length === 1, 'ambiguous channel: specify team/name or id', 409);
            const channel = matches[0];
            check(/^[a-z0-9_-]+$/i.test(channel.name), 'unsupported channel name');
            return {...channel, filter: channel.name};
        }

        async function run(input) {
            check(input && typeof input === 'object' && !Array.isArray(input));
            if (action === 'me') {
                const me = await api('users/me');
                return {username: me.username, name: [me.first_name, me.last_name].filter(Boolean).join(' ')};
            }
            if (action === 'people/search') {
                const term = text(text(input.query, 64).replace(/^@/, ''));
                const people = await api('users/search', {term, limit: 10, allow_inactive: false});
                return people.slice(0, 10).map((p) => ({username: p.username, name: [p.first_name, p.last_name].filter(Boolean).join(' ')}));
            }
            if (action === 'channels/search') {
                const words = text(input.query).toLowerCase().split(/\s+/);
                return (await catalog()).filter((c) => c.type !== 'D' && words.every((word) =>
                    `${c.team || ''} ${c.name} ${c.title}`.toLowerCase().includes(word))).slice(0, 20)
                    .map(({id, name, title, team, type}) => ({id, name, title, team, type}));
            }

            const limit = input.limit ?? (action === 'context' ? 5 : 20);
            check(Number.isInteger(limit) && limit >= 1 && limit <= (action === 'context' ? 10 : 20), 'invalid limit');
            const self = action === 'search' && input.from === 'me';
            check(!pinned || self, 'only --from me searches permitted', 403);
            const me = self && await api('users/me');
            if (self) check(me.id === auth.MMUSERID && username.test(me.username), 'cannot verify current user', 401);
            const terms = action === 'search' && searchTerms(self ? {...input, from: me.username} : input);
            let anchor;
            let channel;
            if (action === 'thread' || action === 'context') {
                let post = text(input.post, 512);
                if (URL.canParse(post)) {
                    const url = new URL(post);
                    const match = url.pathname.match(/^\/[^/]+\/pl\/([a-z0-9]{26})\/?$/);
                    check(match && url.origin === target.origin, 'invalid post link');
                    post = match[1];
                }
                check(id.test(post), 'invalid post id');
                anchor = await api(`posts/${post}`);
                check(anchor.id === post && !anchor.delete_at && id.test(anchor.channel_id), 'post not found', 404);
                channel = {id: anchor.channel_id};
            } else {
                channel = await resolve(input);
            }
            channelId = channel.id;
            check(!pinned || pinned.includes(channelId), 'outside configured channels', 403);
            check(session() === auth, 'session changed', 401);
            if (!scope || scope.until <= Date.now() || scope.user !== auth.MMUSERID) {
                scope = {user: auth.MMUSERID, until: Date.now() + windowMs, channelId, calls: 0, searches: 0, remaining: 100};
            }
            const budget = scope;
            const retry = `retry after ${new Date(budget.until).toISOString()}`;
            check(pinned || budget.channelId === channelId, `another chat is active; ${retry}`, 409);
            check(budget.remaining && budget.calls < 30 && (!terms || budget.searches < 10), `read budget exhausted; ${retry}`, 429);
            budget.calls++;
            const posts = `channels/${channelId}/posts?skipFetchThreads=true`;
            let results;
            if (terms) {
                budget.searches++;
                const prefix = channel.teamId ? `teams/${encodeURIComponent(channel.teamId)}/` : '';
                results = ordered(await api(`${prefix}posts/search`, {terms: `in:${channel.filter} ${terms}`, is_or_search: false, page: 0, per_page: limit}));
            } else if (action === 'recent') {
                results = ordered(await api(`${posts}&per_page=${limit}`));
            } else if (action === 'thread') {
                const root = anchor.root_id || anchor.id;
                check(id.test(root));
                results = ordered(await api(`posts/${root}/thread`)).filter((p) => p.id === root || p.root_id === root);
                // Keep the referenced reply visible even in a long thread.
                results.sort((a, b) => Number(b.id === anchor.id) - Number(a.id === anchor.id));
            } else {
                const n = Math.ceil(limit / 2);
                const before = ordered(await api(`${posts}&before=${anchor.id}&per_page=${n}`));
                const after = ordered(await api(`${posts}&after=${anchor.id}&per_page=${n}`));
                results = [anchor, ...before.slice(0, Math.floor(limit / 2)), ...after.slice(0, n)];
            }
            // Recheck after awaits so concurrent calls cannot overspend or switch accounts.
            check(scope === budget && budget.remaining && Date.now() < budget.until, 'read budget expired or exhausted', 429);
            const allowed = results.filter((p) => p.channel_id === channelId && (!self || p.user_id === me.id) && !p.delete_at && id.test(p.id));
            const selected = allowed.slice(0, Math.min(budget.remaining, limit + Number(action === 'context')));
            budget.remaining -= selected.length;
            if (action === 'context' || action === 'thread') selected.sort((a, b) => a.create_at - b.create_at);
            const authors = [...new Set(selected.map((p) => p.user_id).filter((value) => id.test(value)))];
            const names = new Map(authors.length ? (await api('users/ids', authors)).map((p) => [p.id, p.username]) : []);
            return {channelId, remaining: budget.remaining, expires: new Date(budget.until), truncated: allowed.length > selected.length,
                posts: selected.map((p) => ({id: p.id, root: p.root_id || undefined, author: names.get(p.user_id) || p.user_id,
                    time: new Date(p.create_at), message: p.message, link: `${target.origin}/_redirect/pl/${p.id}`}))};
        }
        readBody(req, async (body) => {
            try {
                let input;
                try { input = JSON.parse(body); } catch { throw new AgentError(400, 'invalid JSON'); }
                const result = await run(input);
                check(session() === auth, 'session changed', 401);
                reply(200, result);
            } catch (error) {
                if (error instanceof AgentError) reply(error.status, {error: error.message});
                else reply(502, {error: 'Mattermost request failed'});
            }
        }, res, 4096);
    };
}
