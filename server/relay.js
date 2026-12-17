// UltraBox Multiplayer Relay Server
// Run with: node relay.js [port]   or   npm start
// Default port: 8765

"use strict";

const { WebSocketServer } = require("ws");

const PORT = parseInt(process.env.PORT || process.argv[2] || "8765", 10);

const MAX_MESSAGE_BYTES = 512 * 1024;
const RATE_LIMIT_WINDOW_MS = 1000;
const RATE_LIMIT_MAX_MSGS = 60;       // high-frequency update messages are expected in jam mode
const RATE_LIMIT_MAX_CONTROL = 10;    // stricter limit for non-update messages (commit, lock, etc.)
const MAX_COMMITS = 50;
const MAX_COMMIT_MSG = 100;
const MAX_USERNAME = 24;

const ROOM_CODE_RE = /^[0-9]{4}$/;
// Titles and channel names are URI encoded inside UltraBox songs.
const HASH_RE = /^[\x21-\x7e]+$/;
const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const DEFAULT_COLORS = ["#4A90D9","#E67E22","#2ECC71","#E74C3C","#9B59B6","#1ABC9C","#F39C12","#3498DB"];

const rooms = new Map();
const { randomBytes } = require("node:crypto");
const identifier = () => randomBytes(24).toString("hex");
const projectPath = id => path.join(process.env.UB_PROJECTS || path.join(__dirname, "projects"), id + ".json");

function announce(room) {
    broadcast(room, null, {type:"memberUpdate", memberCount:room.members.size, peers:getPeers(room)});
}

function projectInfo(room) {
    return {projectId:room.projectId, projectName:room.projectName};
}

function persist(room, immediate = false) {
    if (!room.projectId) return;
    if (room.timer && !immediate) return;
    clearTimeout(room.timer);
    const write = () => {
        room.timer = null;
        try {
            const file = projectPath(room.projectId);
            fs.mkdirSync(path.dirname(file), {recursive:true});
            const {owner,revision,liveHash,roomHash,commits,commitCounter} = room;
            const snapshot = {...projectInfo(room),owner,revision,liveHash,roomHash,commits,commitCounter};
            fs.writeFileSync(file+".tmp", JSON.stringify(snapshot));
            fs.renameSync(file+".tmp",file);
            broadcast(room,null,{type:"saved",...projectInfo(room),revision});
            return true;
        } catch (error) {
            console.error("Save failed", error.message);
            broadcast(room,null,{type:"error", message:"Project save failed. Export a local copy."});
        }
    };
    if (immediate) return write();
    else room.timer = setTimeout(write, 500);
}

function loadProject(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{48}$/.test(id)) return;
    for (const room of rooms.values()) if (room.projectId === id) return room;
    try {
        const data = JSON.parse(fs.readFileSync(projectPath(id),"utf8"));
        const room = {...data, code:generateRoomCode(), members:new Set()};
        rooms.set(room.code, room);
        return room;
    } catch { return; }
}

function generateRoomCode() {
    if (rooms.size >= 10000) throw new Error("Room namespace exhausted");
    const start = require("node:crypto").randomInt(10000);
    let code = String(start).padStart(4,"0");
    for (let i = 1; rooms.has(code); i++) code = String((start+i)%10000).padStart(4,"0");
    return code;
}

function randomUsername() {
    return "user-" + Math.floor(Math.random() * 900 + 100);
}

function randomColor() {
    return DEFAULT_COLORS[Math.floor(Math.random() * DEFAULT_COLORS.length)];
}

function applyIdentity(ws, msg) {
    if (typeof msg.username === "string" && msg.username.trim().length > 0)
        ws._username = msg.username.trim().slice(0, MAX_USERNAME);
    if (typeof msg.color === "string" && COLOR_RE.test(msg.color))
        ws._color = msg.color;
}

function getPeers(room) {
    return Array.from(room.members).map(ws => ({
        clientId: ws._clientId,
        host:ws.host, canEdit:ws.canEdit, requesting:ws.requesting,
        username: ws._username,
        color: ws._color,
    }));
}

function broadcast(room, excludeWs, msg) {
    const payload = JSON.stringify(msg);
    for (const client of room.members) {
        if (client !== excludeWs && client.readyState === 1)
            client.send(payload);
    }
}

function safeSend(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function leaveRoom(ws) {
    if (!ws._room) return;
    const room = rooms.get(ws._room);
    if (room) {
        room.members.delete(ws);
        if (room.listing && ![...room.members].some(member => member.host)) {
            room.listing = "";
            broadcast(room,null,{type:"listing",listing:""});
        }
        if (room.members.size === 0) {
            if (room.timer) persist(room,true);
            rooms.delete(ws._room);
            console.log(`Room "${ws._room}" closed (empty)`);
        } else {
            const memberCount = room.members.size;
            console.log(`${ws._username} left room "${ws._room}" (${memberCount} remaining)`);
            broadcast(room, null, { type: "memberUpdate", memberCount, peers: getPeers(room) });
        }
    }
    ws._room = null;
}

// ── Handlers ──────────────────────────────────────────────────────────────────

function branchProject(ws, room, msg) {
    const source = room.commits.find(c => c.id === msg.commitId);
    const hash = msg.commitId ? source?.hash : msg.songHash;
    const projectName = typeof msg.name === "string" && msg.name.trim().slice(0,60);
    if (!projectName || typeof hash !== "string" || !HASH_RE.test(hash)) {
        safeSend(ws,{type:"error",message:"Choose a version and a branch name."});
        return;
    }
    const origin = (room.projectName || "Room " + room.code) + " / " +
        (source ? "V" + source.versionNumber + " " + source.message : "Private take");
    const commit = {id:"v1", versionNumber:1, hash, message:"From " + origin,
        timestamp:Date.now(), authorName:ws._username, authorColor:ws._color};
    const branch = {projectId:identifier(),projectName,owner:identifier(),members:new Set(),
        revision:0, liveHash:hash,roomHash:hash,commits:[commit],commitCounter:2};
    if (persist(branch,true)) {
        safeSend(ws,{type:"branched", ...projectInfo(branch), owner:branch.owner,
            fromTake:!source, origin});
    } else safeSend(ws,{type:"error",message:"Branch could not be saved. Your song is unchanged."});
}

function handleCreate(ws, msg) {
    const songHash = msg.songHash;
    if (typeof songHash !== "string" || !HASH_RE.test(songHash) || songHash.length === 0) {
        safeSend(ws, { type: "error", message: "Invalid song hash" });
        return;
    }
    applyIdentity(ws, msg);
    leaveRoom(ws);

    let code;
    try { code = generateRoomCode(); }
    catch { safeSend(ws, { type: "error", message: "Server full" }); return; }

    const now = Date.now();
    const initialCommit = {
        id: "v1", hash: songHash, message: "Initial version",
        authorName: ws._username, authorColor: ws._color,
        timestamp: now, versionNumber: 1,
    };

    const room = {
        code,
        owner:identifier(),
        listing:msg.listed ? String(msg.title || "Open session").slice(0,60) : "",
        members: new Set([ws]),
        revision: 0,
        liveHash: songHash,
        roomHash: songHash,
        commits: [initialCommit],
        commitCounter: 2,
    };
    rooms.set(code, room);
    ws._room = code;
    ws.host = ws.canEdit = true;
    ws.requesting = false;

    console.log(`Room "${code}" created by ${ws._username}`);
    safeSend(ws, {
        type: "created",
        listing:room.listing,
        owner:room.owner,
        clientId: ws._clientId,
        revision: room.revision,
        roomCode: code,
        roomHash: songHash,
        liveHash: songHash,
        commits: room.commits,
        memberCount: 1,
        peers: getPeers(room),
    });
}

function handleJoin(ws, msg) {
    const room = msg.projectId ? loadProject(msg.projectId) :
        (typeof msg.roomCode === "string" && ROOM_CODE_RE.test(msg.roomCode) ? rooms.get(msg.roomCode) : null);
    if (!room) {
        safeSend(ws, { type: "error", message: "Room not found" });
        return;
    }
    applyIdentity(ws, msg);
    leaveRoom(ws);
    const roomCode = room.code;
    ws.canEdit = ws.host = msg.owner === room.owner;
    ws.requesting = false;
    room.members.add(ws);
    ws._room = roomCode;
    const memberCount = room.members.size;
    console.log(`${ws._username} joined room "${roomCode}" (${memberCount} members)`);
    safeSend(ws, {
        type: "joined",
        listing:room.listing,
        ...projectInfo(room),
        clientId: ws._clientId,
        revision: room.revision,
        roomCode,
        roomHash: room.roomHash,
        liveHash: room.liveHash,
        commits: room.commits,
        memberCount,
        peers: getPeers(room),
    });
    broadcast(room, ws, { type: "memberUpdate", memberCount, peers: getPeers(room) });
}

function handleUpdate(ws, msg) {
    if (!ws._room) return;
    const room = rooms.get(ws._room);
    if (!room) return;

    const songHash = msg.songHash;
    if (typeof songHash !== "string" || !HASH_RE.test(songHash)) {
        safeSend(ws, {type:"error", message:"This song could not be synced."});
        safeSend(ws, {type:"retry"});
        return;
    }

    // Each socket receives all earlier revisions in order before its own reply.
    if (msg.revision !== room.revision) {
        safeSend(ws, { type: "retry" });
        return;
    }
    room.liveHash = songHash;
    room.revision++;
    safeSend(ws, { type: "accepted", revision: room.revision });
    broadcast(room, ws, { type: "update", songHash, revision: room.revision });
    persist(room);
}

function handleCommit(ws, msg) {
    if (!ws._room) return;
    const room = rooms.get(ws._room);
    if (!room) return;

    // Conflict check: someone committed after this client's last known commit
    const latest = room.commits[room.commits.length - 1];
    if (latest && msg.revision !== room.revision) {
        safeSend(ws, { type: "commitConflict", latestCommit: latest });
        return;
    }

    const hash = room.liveHash;
    let message = typeof msg.message === "string" ? msg.message.trim() : "";
    if (!message) message = "Checkpoint";
    if (message.length > MAX_COMMIT_MSG) message = message.slice(0, MAX_COMMIT_MSG);

    const versionNumber = room.commitCounter++;
    const commit = {
        id: "v" + versionNumber,
        hash,
        message,
        authorName: ws._username,
        authorColor: ws._color,
        timestamp: Date.now(),
        versionNumber,
    };
    room.commits.push(commit);
    if (room.commits.length > MAX_COMMITS) room.commits.shift();
    room.roomHash = hash;
    room.liveHash = hash;


    console.log(`Room "${ws._room}": V.${versionNumber} by ${ws._username} — "${message}"`);
    broadcast(room, null, { type: "committed", commit, roomHash: hash, revision: ++room.revision });
    persist(room);
}

function handleSetIdentity(ws, msg) {
    applyIdentity(ws, msg);
    if (!ws._room) return;
    const room = rooms.get(ws._room);
    if (!room) return;
    broadcast(room, null, { type: "memberUpdate", memberCount: room.members.size, peers: getPeers(room) });
}

function handleRestoreVersion(ws, msg) {
    if (!ws._room) return;
    const room = rooms.get(ws._room);
    if (!room) return;
    if (msg.revision !== room.revision) {
        safeSend(ws, {type:"error", message:"Song changed. Review before restoring."});
        return;
    }
    const target = room.commits.find(c => c.id === msg.commitId);
    if (!target) { safeSend(ws, { type: "error", message: "Version not found" }); return; }

    const versionNumber = room.commitCounter++;
    const commit = {
        id: "v" + versionNumber,
        hash: target.hash,
        message: `Restored V.${target.versionNumber}`,
        authorName: ws._username,
        authorColor: ws._color,
        timestamp: Date.now(),
        versionNumber,
    };
    room.commits.push(commit);
    if (room.commits.length > MAX_COMMITS) room.commits.shift();
    room.roomHash = target.hash;
    room.liveHash = target.hash;

    console.log(`Room "${ws._room}": V.${versionNumber} restored to V.${target.versionNumber} by ${ws._username}`);
    broadcast(room, null, { type: "restored", commit, roomHash: target.hash, revision: ++room.revision });
    persist(room);
}

// ── Server ────────────────────────────────────────────────────────────────────

const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");
const root = path.resolve(__dirname, "../website");
const mime = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json", ".ico": "image/x-icon",
    ".woff2": "font/woff2", ".gif": "image/gif", ".jpg": "image/jpeg",
};
const server = http.createServer((req, res) => {
    let route;
    try { route = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
    catch { res.writeHead(400).end(); return; }
    if (route === "/rooms") {
        const entries = [];
        for (const room of rooms.values()) {
            if (room.listing) entries.push({code:room.code,title:room.listing,count:room.members.size});
        }
        res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});
        res.end(JSON.stringify(entries));
        return;
    }
    if (route.endsWith("/")) route += "index.html";
    const file = path.resolve(root, "." + route);
    if (!file.startsWith(root + path.sep) || /[:\0]/.test(route)) {
        res.writeHead(404).end();
        return;
    }
    fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) return res.writeHead(404).end();
        res.writeHead(200, {
            "Content-Type": mime[path.extname(file)] || "application/octet-stream",
            "Content-Length": stat.size, "Cache-Control": "no-cache",
        });
        if (req.method === "HEAD") return res.end();
        fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
    });
});
const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES });
module.exports = server;
if (require.main === module) server.listen(PORT, () => {
    console.log(`UltraBox   http://localhost:${PORT}`);
    let lan;
    for (const entry of Object.values(require("node:os").networkInterfaces()).flat()) {
        if (entry.family === "IPv4" && !entry.internal) {
            console.log(`LAN        http://${entry.address}:${PORT}`);
            if (!lan && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(entry.address)) lan = entry.address;
        }
    }
    if (process.platform === "win32" && process.env.UB_OPEN === "1") {
        const url = "http://" + (lan || "localhost") + ":" + PORT + "/";
        require("node:child_process").spawn("explorer.exe", [url], {windowsHide:true})
            .on("error", () => console.log("Open " + url));
    }
    console.log("Open File > Multiplayer Session. Press Ctrl+C to stop.");
});

wss.on("connection", (ws) => {
    ws._room = null;
    ws._clientId = Math.random().toString(36).slice(2, 10);
    ws._username = randomUsername();
    ws._color = randomColor();
    ws._msgCount = 0;
    ws._controlCount = 0;
    ws._windowStart = Date.now();

    ws.on("message", (data, isBinary) => {
        if (isBinary) { ws.close(1003, "Binary not supported"); return; }
        if (data.length > MAX_MESSAGE_BYTES) { ws.close(1009, "Message too large"); return; }

        const now = Date.now();
        if (now - ws._windowStart > RATE_LIMIT_WINDOW_MS) { ws._windowStart = now; ws._msgCount = 0; ws._controlCount = 0; }
        if (++ws._msgCount > RATE_LIMIT_MAX_MSGS) { ws.close(1008, "Rate limit exceeded"); return; }

        // Parse early so we can apply the stricter control-message limit before dispatch.
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { ws.close(1007, "Invalid JSON"); return; }
        if (!msg || typeof msg.type !== "string") return;
        if (!["update", "cursor"].includes(msg.type) && ++ws._controlCount > RATE_LIMIT_MAX_CONTROL) {
            safeSend(ws, { type: "error", message: "Control message rate limit exceeded" });
            return;
        }

        const active = rooms.get(ws._room);
        if (["update","commit","branch"].includes(msg.type) && !ws.canEdit) {
            safeSend(ws,{type:"error",message:"Ask the host for editing access."});
            return;
        }
        if (["saveProject","access","restoreVersion","listing"].includes(msg.type) && (!active || !ws.host)) {
            safeSend(ws,{type:"error",message:"Only the host can do that."});
            return;
        }
        switch (msg.type) {
            case "branch":
                if (active) branchProject(ws,active,msg);
                break;
            case "listing":
                active.listing = msg.listed ? String(msg.title || "Open session").slice(0,60) : "";
                broadcast(active,null,{type:"listing",listing:active.listing});
                break;
            case "saveProject":
                if (!active.projectId) active.projectId = identifier();
                active.projectName = String(msg.name || "").trim().slice(0,60) || "Untitled";
                persist(active,true);
                break;
            case "requestEdit":
                if (active && !ws.canEdit) { ws.requesting = true; announce(active); }
                break;
            case "access": {
                const peer = [...active.members].find(p=>p._clientId === msg.clientId);
                if (peer && !peer.host) {
                    peer.canEdit = msg.allow === true;
                    peer.requesting = false;
                    announce(active);
                    safeSend(peer,{type:"access",songHash:active.liveHash,revision:active.revision});
                }
                break;
            }
            case "cursor":
            case "chat": {
                const room = rooms.get(ws._room);
                if (!room) break;
                if (!ws.canEdit) break;
                const event = { type: msg.type, clientId: ws._clientId };
                if (msg.type === "chat") {
                    if (typeof msg.text !== "string" || !msg.text.trim()) break;
                    event.text = msg.text.trim().slice(0, 400);
                } else if (msg.type === "cursor") {
                    if (![msg.channel, msg.bar].every(n => Number.isInteger(n) && n >= 0)) break;
                    event.channel = msg.channel;
                    event.bar = msg.bar;
                    event.area = ["pattern", "track"].includes(msg.area) ? msg.area : "";
                    if (![msg.x, msg.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) break;
                    event.x = msg.x;
                    event.y = msg.y;
                }
                for (const user of room.members) {
                    if (user.canEdit && (user !== ws || msg.type === "chat")) safeSend(user,event);
                }
                break;
            }
            case "create":         handleCreate(ws, msg); break;
            case "join":           handleJoin(ws, msg); break;
            case "update":         handleUpdate(ws, msg); break;
            case "commit":         handleCommit(ws, msg); break;
            case "setIdentity":    handleSetIdentity(ws, msg); break;
            case "restoreVersion": handleRestoreVersion(ws, msg); break;
        }
    });

    ws.on("close", () => leaveRoom(ws));
    ws.on("error", (err) => { console.error("Socket error:", err.message); leaveRoom(ws); });
});

process.on("exit", () => { for (const room of rooms.values()) if (room.timer) persist(room,true); });
process.on("SIGINT", () => {
    for (const room of rooms.values()) if (room.timer) persist(room,true);
    for (const ws of wss.clients) ws.terminate();
    console.log("\nShutting down relay server...");
    wss.close(() => process.exit(0));
});
