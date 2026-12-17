"use strict";

const assert = require("node:assert/strict");
const { WebSocket } = require("ws");

async function main() {
    const { default: server } = await import("../api/ws.js");
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = `127.0.0.1:${server.address().port}`;
    const socket = new WebSocket(`ws://${address}/ws`);
    try {
        await new Promise((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
        });
        const created = new Promise((resolve, reject) => {
            socket.once("message", data => resolve(JSON.parse(data.toString())));
            socket.once("error", reject);
        });
        socket.send(JSON.stringify({type:"create",listed:true,title:"Vercel test",songHash:"test-song"}));
        const result = await created;
        assert.equal(result.type, "created");
        assert.match(result.roomCode, /^[0-9]{4}$/);
        const response = await fetch(`http://${address}/rooms`);
        assert.equal(response.status, 200);
        const rooms = await response.json();
        assert(rooms.some(room => room.code === result.roomCode && room.title === "Vercel test"));
        console.log("WebSocket room creation and public lobby passed");
    } finally {
        socket.close();
        server.close();
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
