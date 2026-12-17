# UltraBox rooms

## Start on Windows

1. Install Node.js LTS with npm if needed. Double-click **UB-Multiplayer-Start → Start-UltraBox.bat**. The launcher installs missing packages, builds the editor and opens a browser. Keep the console open. The two older launch steps are no longer needed.
2. Choose **File → Multiplayer Session → Create New Room**. Your current song becomes version 1.
3. Choose **Invite**. On a local network you may see a copy dialog. Use Ctrl+C. Friends can also open the same LAN address and enter the four-digit code under **File → Multiplayer Session**.
4. If the computer has several network adapters, the first LAN address might belong to a VPN. Use the Wi-Fi or Ethernet address printed by the launcher that your friends can reach. Localhost works only on your computer. Allow Node on your private network if Windows prompts you.
5. To keep the room, choose **Save Project** and enter a name. Wait for **Saved** and copy a new **Invite** link. Otherwise the room disappears when everyone leaves. Stop the server with Ctrl+C.

## Find a room

Open **File → Multiplayer Session**. Choose a public room from the lobby, paste a four-digit code (including any leading zero), or open an invite link. Codes are local to the server.

New rooms are unlisted by default. Select **List publicly in the lobby** at creation or **Go public** in the sidebar. **Unlist** removes the listing. A room also leaves the lobby when its last host disconnects. Four digits are easy to guess. Unlisted rooms have no password. Use a private network or restrict website access for confidential work.

## Save and reopen

The host can reopen saved songs from **File → Multiplayer Session → Recent Projects**. The list holds the 20 most recent projects for this browser and server address. Keep using the same browser profile and URL. Clearing site data loses host access. Keep an exported song as a backup.

The saved project link works after a restart. It opens as a listener for other browsers. The four-character code is for the currently active room. An earlier temporary invite won't reopen a saved project after it closes.

New arrivals can listen, control their own playback and request editing. Approve or revoke access under **People**. Editor access lasts for the connection. Only the host can save a project or restore a checkpoint. Guests can hear the full song, so only share links and codes with intended listeners.

## Collaborate

- **Live** applies incoming song edits. Turn it off to keep listening to your current mix while you work. Your own edits still go out. Chat, people and cursors stay visible. Turn Live on to catch up. Play, pause and seeking always stay local.
- **Private take** pauses both incoming and outgoing song edits. Start it when Live is on. **Share take** merges with the latest room song. **Discard** catches up without publishing. **Save as branch** saves a separate project and leaves your take open until you choose what to do. A private take stays in your tab until you save or share it.
- **People** shows each person's selected track and bar. Pattern cursors appear when you're viewing the same track and bar. **Mute** hides a person's cursor and new messages for you.
- **My mixer** sets volume, mute and solo for your own playback. Volume and solo reset when you leave. Review your mutes after adding, removing or reordering tracks.
- **Project history** holds up to 50 named versions. Enter a version name and click **Save** to make a checkpoint. Open a version in a separate tab or restore it for everyone. Turn on Live before saving or restoring. Editors can create checkpoints. Only the host can restore.
- Two people can edit different notes in one pattern. For changes to the same note onset, the last edit submitted to the server wins. A chord and its bends are one note. Incompatible overlaps or simultaneous changes to the song structure can still conflict. Choose **Open my copy** on the warning to recover your version.
- Chat is live and visible only to editors. Checkpoints live with the project. Temporary rooms have no disk backup.
- Saved projects are JSON files under `server/projects` by default. Set `UB_PROJECTS` to a persistent directory outside the website folder for hosted servers. The server batches writes for up to half a second. Back up that directory and export individual songs regularly.

## Branch a version

In **Project history**, choose **Branch** next to a named version. Approved editors can each save a private copy. Only the creator gets host access and a Recent Projects entry for that branch. Its first version records the source. Use **Open branch** in the notification or reopen it from Recent Projects. A branch is independent. Future changes do not sync with the original. Share its own invite link if you want guests.

## Run from the repository root

```sh
npm ci --include=dev --ignore-scripts
npm ci --prefix server
npm run multiplayer
```

The default address is http://localhost:8765. Set PORT to choose another port. The editor and WebSocket endpoint share the same Node process. Only the host needs Node.

## Public HTTPS domain

Use a single Node web service with WebSocket support. Build from the repository root using the two install commands above and `npm run build-room`. Start it with `node server/relay.js`. A sample service definition is in [server/render.yaml](server/render.yaml). Use one instance because rooms live in that process. The sample has no persistent disk. Configure one and set UB_PROJECTS before relying on autosave across redeployments.

For a self-managed domain, point DNS to the host, make HTTPS reachable, and forward the entire site including WebSocket upgrades at `/ws` to the Node service. An example Caddyfile for a proxy on the same host follows.

```caddyfile
music.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

Replace the example hostname and open the editor through your HTTPS domain before creating invites. The editor chooses WSS automatically. A LAN link alone won't work over the internet.

## Integration test

With the Electron development dependency and its binary installed, run `npm run build-room` then `npx electron server/test-room.cjs`. The test opens three hidden editors on an ephemeral loopback port. The launcher skips Electron's installation scripts because web hosting does not need Electron.
