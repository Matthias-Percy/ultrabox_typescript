import { HTML } from "imperative-html/dist/esm/elements-strict";
import { SongDocument } from "./SongDocument";
import { Prompt } from "./Prompt";
import { RoomEvent, DEFAULT_RELAY } from "./MultiplayerClient";

const { button, div, h2, input, label, p, span, hr } = HTML;

const VALID_CODE_CHARS = /[^0-9]/g;

// ── Persistent session UI (status strip + floating panel) ─────────────────────
// Created once on first connection; lives on document.body for the session lifetime.

let _sessionUI: MultiplayerSessionUI | null = null;

export function getOrCreateSessionUI(doc: SongDocument): MultiplayerSessionUI {
    if (!_sessionUI) _sessionUI = new MultiplayerSessionUI(doc);
    return _sessionUI;
}

class MultiplayerSessionUI {
    private readonly _panel = div({class: "ub-room"});
    private readonly _people = div();
    private readonly _tracks = div({class: "ub-tracks"});
    private readonly _messages = div({class: "ub-messages", role: "log"});
    private readonly _code = span();
    private readonly _versions = div({class: "ub-versions"});
    private readonly _live = input({type: "checkbox"});
    private readonly _muted = new Set<string>();
    private readonly _positions = new Map<string, Extract<RoomEvent, {type:"cursor"}>>();
    private readonly _markers = new Map<string, HTMLElement>();
    private _room = "";
    private _lastCursor = "";
    private _lastTrackState = "";

    constructor(private readonly _doc: SongDocument) {
        const mp = _doc.multiplayer;
        const style = document.createElement("style");
        style.textContent = `
            @media(min-width:1030px) {
                body.ub-sharing { width:calc(100% - 302px) !important; margin:0 302px 0 0 !important; }
                body.ub-sharing #beepboxEditorContainer { box-sizing:border-box; max-width:none; padding-inline:6px; }
                body.ub-sharing .beepboxEditor { max-width:none; width:100%; }
            }
            .ub-room {
                position:fixed; top:0; bottom:0; right:0; z-index:998; width:min(302px,100vw);
                box-sizing:border-box; padding:16px; overflow:auto; display:none;
                background:var(--editor-background,#181824); color:var(--primary-text,white);
                border-left:1px solid var(--ui-widget-background,#444); font:13px/1.4 system-ui;
                box-shadow:-5px 0 18px #0002; color-scheme:dark;
            }
            .ub-room [hidden] { display:none !important; }
            .ub-room .ub-person { display:flex; flex-wrap:wrap; align-items:center; gap:4px; padding:4px 0; }
            .ub-person > span:first-child { flex:1; min-width:65px; overflow-wrap:anywhere; }
            .ub-room .ub-person button { font-size:11px; padding:4px 6px; }
            .ub-room .ub-tracks input[type=range] { padding:0; width:100%; accent-color:var(--link-accent); }
            .ub-room.ub-open { display:flex; flex-direction:column; gap:10px; }
            .ub-room > * { flex-shrink:0; }
            .ub-room .ub-row { display:flex; gap:6px; align-items:center; }
            .ub-room .ub-row > :first-child { flex:1; min-width:0; overflow-wrap:anywhere; }
            .ub-room button,.ub-room input { font:inherit; min-width:0; color:inherit; background:var(--ui-widget-background,#333); border:0; border-radius:5px; padding:6px 8px; }
            .ub-room button,.ub-room summary,.ub-room label { cursor:pointer; }
            .ub-room button:hover { filter:brightness(1.25); }
            .ub-room button:disabled { opacity:.55; }
            .ub-room input[type=checkbox] { accent-color:var(--link-accent,#73ebcf); vertical-align:middle; }
            .ub-room input[type=color] { width:32px; padding:2px; }
            .ub-room h3 { margin:0; font-size:11px; text-transform:uppercase; letter-spacing:1.3px; color:var(--secondary-text,#bbb); }
            .ub-room .ub-row > strong { color:var(--link-accent); }
            .ub-room strong { font:600 19px monospace; letter-spacing:2px; }
            .ub-room summary { font-weight:600; }
            .ub-room details { border-top:1px solid var(--ui-widget-background,#444); padding-top:8px; }
            .ub-room details[open] summary { margin-bottom:8px; }
            .ub-room .ub-messages { flex:1 0 110px; overflow:auto; overflow-wrap:anywhere; user-select:text; }
            .ub-room .ub-messages > div { margin-bottom:6px; }
            .ub-room .ub-tracks,.ub-room .ub-versions { max-height:168px; overflow:auto; }
            .ub-room .ub-tracks label { display:block; padding:3px 0; }
            .ub-room .ub-row + .ub-row { margin-top:5px; }
            .ub-marker { position:fixed; pointer-events:none; z-index:990; font:bold 11px system-ui; color:white; padding:2px 5px; border-radius:0 6px 6px; text-shadow:0 1px 3px black; }
        `;
        document.head.appendChild(style);
        const row = (...nodes: HTMLElement[]) => div({class:"ub-row"}, ...nodes);
        const action = (name: string, fn: () => void) => {
            const el = button({type:"button"}, name);
            el.onclick = fn;
            return el;
        };
        const details = (name: string, ...children: HTMLElement[]) => {
            const section = document.createElement("details");
            const title = document.createElement("summary");
            title.textContent = name;
            section.append(title, ...children);
            return section;
        };
        const reopen = action("Room", () => {
            this._panel.classList.add("ub-open");
            document.body.classList.add("ub-sharing");
            window.dispatchEvent(new Event("resize"));
            reopen.hidden = true;
        });
        reopen.className = "ub-reopen";
        reopen.style.cssText = "position:fixed;right:6px;bottom:8px;z-index:998";
        reopen.hidden = true;
        const fold = action("Hide", () => {
            this._panel.classList.remove("ub-open");
            document.body.classList.remove("ub-sharing");
            window.dispatchEvent(new Event("resize"));
            reopen.hidden = false;
        });
        fold.className = "ub-fold";
        const invite = action("Invite", async () => {
            const url = mp.getRoomUrl();
            if (["localhost","127.0.0.1"].includes(location.hostname)) {
                window.prompt("This link works on this computer. For friends, open the LAN address in the server window and join using the room code.", url);
                return;
            }
            try {
                await navigator.clipboard.writeText(url);
                invite.textContent = "Copied";
                setTimeout(() => invite.textContent = "Invite", 1600);
            } catch { window.prompt("Copy your room link", url); }
        });
        const username = input({value:mp.username, maxLength:24, title:"Display name"});
        const color = input({type:"color", value:mp.color, title:"Your cursor color"});
        const chat = input({placeholder:"Message the room", maxLength:400});
        const send = () => {
            if (chat.value.trim()) mp.publish({type:"chat", text:chat.value});
            chat.value = "";
            chat.focus();
        };
        chat.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) send(); };
        const note = input({placeholder:"Version name", maxLength:100});
        const save = action("Save", () => { mp.commit(note.value); note.value = ""; });
        this._live.onchange = () => mp.toggleJamMode();
        const project = span({style:"overflow-wrap:anywhere"});
        const saveProject = action("Save Project", () => {
            const name = window.prompt("Name this project. Future edits will save automatically.", _doc.song.title);
            if (name?.trim()) mp.control("saveProject",{name});
        });
        const request = action("Request editing", () => mp.control("requestEdit"));
        const live = label({title:"Off pauses incoming edits. Your changes still go out."},this._live, " Live");
        const chatHeader = HTML.h3("Room chat");
        const compose = row(chat, action("Send", send));
        const historyPanel = details("Project history",row(note,save),this._versions);
        const take = action("Private take", () => mp.beginTake());
        take.title = "Experiment without sending edits, then share or discard";
        const branch = (id?:string) => {
            const name = window.prompt("Name your private branch", (mp.projectName || _doc.song.title) + " alternate");
            if (name?.trim()) mp.branch(name.trim(),id);
        };
        const finish = row(action("Share take", () => mp.finishTake(true)),action("Discard", () => {
            if (confirm("Discard your private take and return to the room?")) mp.finishTake(false);
        }));
        const takeBranch = action("Save as branch", () => branch());
        const visibility = action("List publicly", () => {
            if (mp.listing) mp.control("listing",{listed:false});
            else {
                const title = window.prompt("Public lobby name. Anyone can join and listen.",mp.projectName || _doc.song.title);
                if (title?.trim()) mp.control("listing",{listed:true,title:title.trim()});
            }
        });
        const branches = div();
        const showBranches = () => {
            branches.replaceChildren();
            if (!mp.projectId) return;
            const ids: string[] = JSON.parse(localStorage.getItem("ub-branches:"+mp.projectId) || "[]");
            for (const p of mp.recent.filter(p => ids.includes(p.id))) {
                branches.append(action("Open branch · "+p.name,()=>window.open(mp.projectUrl(p.id),"_blank","noopener")));
            }
        };
        historyPanel.append(branches);
        mp.onBranch = (id,name) => {
            if (mp.projectId) {
                const key = "ub-branches:"+mp.projectId;
                const ids = JSON.parse(localStorage.getItem(key) || "[]");
                localStorage.setItem(key,JSON.stringify([id,...ids].slice(0,20)));
                showBranches();
            }
            const link = mp.projectUrl(id);
            this._notice("Private branch saved · "+name,{label:"Open branch",fn:()=>window.open(link,"_blank","noopener")});
        };
        const mixer = details("My mixer", this._tracks);
        const listener = span("Listening only");
        this._panel.append(
            row(HTML.strong(this._code), invite, visibility, fold),
            row(project, saveProject),
            row(live,listener,take,action("Leave", () => {
                if (!mp.privateTake || confirm("Leave with your private song open locally?")) mp.disconnect();
            })),request,finish,takeBranch,
            HTML.h3("People"), this._people, mixer, historyPanel,
            chatHeader, this._messages, compose,
            details("My profile", row(username, color, action("Save", () => mp.setIdentity(username.value, color.value))))
        );
        mp.onProject = () => {
            project.textContent = mp.projectId ? mp.projectName + (mp.saving ? " · Saving…" : " · Saved") : "Temporary room";
            visibility.hidden = !mp.host;
            visibility.textContent = mp.listing ? "Unlist" : "Go public";
            visibility.title = mp.listing || "Unlisted. Only people with a code or link can join.";
            saveProject.hidden = !mp.host || !!mp.projectId;
        };
        this._panel.addEventListener("click", e => {
            if ((e.target as HTMLElement).closest("input,button,summary")) return;
            document.querySelector<HTMLElement>(".beepboxEditor")?.focus();
        });
        this._panel.onkeydown = e => e.stopPropagation();
        document.body.append(this._panel, reopen);
        const listenerMode = (active: boolean) => {
            const selector = [".pattern-area",".track-area",".instrument-settings-area",".song-settings-area",
                ".version-area",".recordButton",".menu-area"].map(s => ".beepboxEditor " + s).join(",");
            document.querySelectorAll<HTMLElement>(selector).forEach(el => el.inert = active);
        };
        mp.onStatusChange = () => {
            if (mp.status === "connected") {
                if (this._room !== mp.roomCode) this.show();
                return;
            }
            this._panel.classList.remove("ub-open");
            listenerMode(false);
            document.body.classList.remove("ub-sharing");
            reopen.hidden = true;
            this._room = "";
            _doc.synth.monitorGains = [];
            _doc.synth.monitorSolo = -1;
            chat.value = note.value = "";
            this._messages.replaceChildren();
            this._positions.clear();
            this._muted.clear();
            this._clearMarkers();
            window.dispatchEvent(new Event("resize"));
        };
        mp.onJamModeChange = () => {
            this._live.checked = mp.jamMode;
            this._live.disabled = mp.privateTake;
            take.hidden = !mp.canEdit || !mp.jamMode;
            takeBranch.hidden = finish.hidden = !mp.canEdit || !mp.privateTake;
            save.disabled = !mp.jamMode;
            this._live.parentElement!.lastChild!.textContent = mp.privateTake ? " Private take" : mp.jamMode ? " Live" : " Live off · still sending";
            this._draw();
        };
        mp.onPeersUpdate = () => {
            mp.onProject?.();
            listenerMode(!mp.canEdit);
            take.hidden = !mp.canEdit || !mp.jamMode;
            takeBranch.hidden = finish.hidden = !mp.canEdit || !mp.privateTake;
            request.hidden = listener.hidden = mp.canEdit;
            request.disabled = !!mp.self?.requesting;
            request.textContent = request.disabled ? "Waiting for host" : "Request editing";
            for (const el of [live,compose,chatHeader,this._messages,mixer,historyPanel]) el.hidden = !mp.canEdit;
            if (!mp.canEdit) {
                this._positions.clear();
                this._messages.replaceChildren();
                _doc.synth.monitorGains = [];
                _doc.synth.monitorSolo = -1;
            }
            this._lastCursor = "";
            for (const id of this._positions.keys()) {
                if (!mp.peers.some(p => p.clientId === id && p.canEdit)) {
                    this._positions.delete(id);
                    this._markers.get(id)?.remove();
                    this._markers.delete(id);
                }
            }
            this._refreshPeople();
            this._draw();
        };
        mp.onCommitsUpdate = () => {
            showBranches();
            this._versions.replaceChildren();
            for (const c of [...mp.commits].reverse()) {
                const item = div({style:"padding:8px 0;border-bottom:1px solid var(--ui-widget-background);overflow-wrap:anywhere"},
                    div("V"+c.versionNumber+" · "+c.message),
                    div({style:"font-size:11px;color:var(--secondary-text);margin:3px 0 6px"}, c.authorName+" · "+new Date(c.timestamp).toLocaleString()),
                    row(action("Open", () => window.open(location.pathname + "#" + c.hash, "_blank","noopener")),
                        action("Branch",()=>branch(c.id)),
                        ...(mp.host ? [action("Restore", () => {
                            if (!mp.jamMode) return this._notice("Go Live before restoring.");
                            if (confirm("Replace the room song with version " + c.versionNumber + "?")) mp.restoreVersion(c.id);
                        })] : [])));
                this._versions.append(item);
            }
        };
        mp.onCommitConflict = () => this._notice("Room changed. Review the latest song and save again.");
        mp.onToast = (msg, action) => this._notice(msg.replace(/^#[0-9a-f]{6}\|/i, ""), action);
        mp.onEvent = event => {
            const peer = mp.peers.find(p => p.clientId === event.clientId);
            if (!peer || this._muted.has(peer.clientId)) return;
            if (event.type === "chat") {
                const name = HTML.b(peer.username + "  ");
                name.style.color = peer.color;
                this._messages.append(div(name, event.text));
                if (this._messages.childElementCount > 100) this._messages.firstChild!.remove();
                this._messages.scrollTop = this._messages.scrollHeight;
            } else if (event.type === "cursor") {
                const last = this._positions.get(peer.clientId);
                this._positions.set(peer.clientId, event);
                if (last?.channel !== event.channel || last?.bar !== event.bar) this._refreshPeople();
                this._draw();
            }
        };
        let dragging = false, editing = false;
        document.addEventListener("pointerdown", e => {
            dragging = !!(e.target as Element).closest(".beepboxEditor");
            if (dragging && this._room) mp.setEditing(editing = true);
        }, true);
        const released = () => { dragging = false; };
        window.addEventListener("pointerup", released, true);
        window.addEventListener("pointercancel", released, true);
        window.addEventListener("blur", released);
        let area = "", x = 0, y = 0;
        document.addEventListener("pointermove", e => {
            if (!this._room) return;
            const target = (e.target as Element).closest(".ub-pattern, .trackContainer");
            area = "";
            if (!target) return;
            const r = target.getBoundingClientRect();
            area = target.classList.contains("ub-pattern") ? "pattern" : "track";
            x = (e.clientX-r.left)/r.width;
            y = (e.clientY-r.top)/r.height;
        });
        document.addEventListener("pointerout", e => { if (!e.relatedTarget) area = ""; });
        window.setInterval(() => {
            if (!this._room) return;
            const busy = dragging || _doc.synth.recording;
            if (editing !== busy) mp.setEditing(editing = busy);
            const event = {type:"cursor" as const, area, x, y, channel:_doc.channel, bar:_doc.bar};
            const key = JSON.stringify(event);
            if (key !== this._lastCursor) {
                mp.publish(event);
                this._lastCursor = key;
            }
        }, 65);
        _doc.notifier.watch(() => {
            if (!this._room) return;
            this._refreshTracks();
            this._draw();
        });
        window.addEventListener("scroll", () => { if (this._room) this._draw(); }, true);
        window.addEventListener("resize", () => { if (this._room) this._draw(); });
    }

    public show(): void {
        this._panel.parentElement!.querySelectorAll<HTMLElement>(".ub-reopen").forEach(el=>el.hidden=true);
        this._room = this._doc.multiplayer.roomCode || "";
        this._code.textContent = this._room;
        this._lastCursor = "";
        document.body.classList.add("ub-sharing");
        this._panel.classList.add("ub-open");
        this._refreshPeople();
        window.dispatchEvent(new Event("resize"));
    }

    private _notice(msg: string, action?: { label:string; fn:()=>void }): void {
        const toast = div({style:"position:fixed;bottom:24px;left:50%;transform:translateX(-50%);padding:12px;background:#252534;color:white;border-radius:8px;z-index:1200"},msg);
        if (action) {
            const btn = button(action.label);
            btn.onclick = () => { action.fn(); toast.remove(); };
            toast.append(" ", btn);
        }
        document.body.append(toast);
        setTimeout(() => toast.remove(), action ? 30000 : 4500);
    }

    private _refreshPeople(): void {
        const mp = this._doc.multiplayer;
        this._people.replaceChildren();
        for (const p of mp.peers) {
            const self = p.clientId === mp.clientId;
            const pos = this._positions.get(p.clientId);
            const name = span(p.username + (self ? " (you)" : ""));
            name.style.color = p.color;
            const item = div({class:"ub-person"},name);
            if (p.host) item.append(span("Host"));
            else if (!p.canEdit) item.append(span(p.requesting ? "Requested" : "Listener"));
            if (mp.host && !p.host) {
                const access = button(p.canEdit ? "Revoke" : p.requesting ? "Approve" : "Allow");
                access.onclick = () => mp.control("access",{clientId:p.clientId,allow:!p.canEdit});
                item.append(access);
            }
            if (pos) item.append(span("T" + (pos.channel+1) + " · B" + (pos.bar+1)));
            if (!self && mp.canEdit && p.canEdit) {
                const muted = this._muted.has(p.clientId);
                const btn = button({title:"Hide their cursor and new messages locally"},muted ? "Unmute" : "Mute");
                btn.onclick = () => {
                    if (muted) this._muted.delete(p.clientId);
                    else this._muted.add(p.clientId);
                    this._refreshPeople();
                    this._draw();
                };
                item.append(btn);
            }
            this._people.append(item);
        }
        this._lastTrackState = "";
        this._refreshTracks();
    }

    private _refreshTracks(): void {
        const doc = this._doc;
        const state = JSON.stringify(doc.song.channels.map(ch => [ch.name,ch.muted]));
        if (state === this._lastTrackState) return;
        this._lastTrackState = state;
        this._tracks.replaceChildren();
        doc.song.channels.forEach((ch,i) => {
            const names = doc.multiplayer.peers.filter(p => this._positions.get(p.clientId)?.channel === i).map(p => p.username);
            const check = input({type:"checkbox"});
            check.checked = ch.muted;
            check.onchange = () => {
                doc.song.channels[i].muted = check.checked;
                doc.notifier.changed();
                doc.notifier.notifyWatchers();
            };
            const solo = button(doc.synth.monitorSolo === i ? "Unsolo" : "Solo");
            solo.onclick = () => {
                doc.synth.monitorSolo = doc.synth.monitorSolo === i ? -1 : i;
                this._lastTrackState = "";
                this._refreshTracks();
            };
            const gain = input({type:"range", min:"0",max:"150",step:"1",title:"Local track volume"});
            gain.value = String(Math.round((doc.synth.monitorGains[i] ?? 1)*100));
            const amount = span(gain.value+"%");
            gain.oninput = () => {
                doc.synth.monitorGains[i] = Number(gain.value)/100;
                amount.textContent = gain.value+"%";
            };
            this._tracks.append(div(span((i+1)+". "+(ch.name || "Track")+(names.length ? " · "+names.join(", ") : "")),
                div({class:"ub-row"},gain,amount,label(check,"Mute"),solo)));

        });
    }

    private _clearMarkers(): void {
        this._markers.forEach(marker => marker.remove());
        this._markers.clear();
    }

    private _draw(): void {
        const doc = this._doc;
        this._markers.forEach(marker => marker.hidden = true);

        for (const [id, pos] of this._positions) {
            if (!pos.area || this._muted.has(id)) continue;
            const pattern = pos.area === "pattern";
            if (pattern && (doc.channel !== pos.channel || doc.bar !== pos.bar)) continue;
            const target = document.querySelector(pattern ? ".ub-pattern" : ".trackContainer");
            const peer = doc.multiplayer.peers.find(p => p.clientId === id);
            if (!target || !peer) continue;
            const rect = target.getBoundingClientRect();
            const x = rect.left + pos.x*rect.width, y = rect.top + pos.y*rect.height;
            const clip = target.closest(".trackAndMuteContainer")?.getBoundingClientRect();
            if (clip && (x < clip.left || x > clip.right || y < clip.top || y > clip.bottom)) continue;
            let marker = this._markers.get(id);
            if (!marker) {
                marker = span({class:"ub-marker"});
                document.body.append(marker);
                this._markers.set(id,marker);
            }
            marker.textContent = peer.username;
            marker.style.background = peer.color;
            marker.style.left = x+"px";
            marker.style.top = y+"px";
            marker.hidden = false;
        }
    }
}

// ── Connect modal (implements Prompt) ─────────────────────────────────────────

export class MultiplayerPrompt implements Prompt {
    private readonly _listed = input({type:"checkbox"});
    private readonly _lobby = div({style:"max-height:140px;overflow:auto;margin:6px 0"});
    private readonly _relayInput: HTMLInputElement = input({
        type: "text",
        style: "width:100%;box-sizing:border-box;",
        placeholder: "ws://localhost:8765",
    });
    private readonly _createButton: HTMLButtonElement = button({
        class: "okayButton",
        style: "width:100%;margin-top:4px;",
    }, "Create New Room");
    private readonly _codeInput: HTMLInputElement = input({
        type: "text",
        style: "width:5em;box-sizing:border-box;text-align:center;font-size:1.1em;letter-spacing:0.15em;font-weight:bold;",
        placeholder: "0000",
        inputmode: "numeric",
        maxLength: 4,
    });
    private readonly _joinButton: HTMLButtonElement = button({
        style: "margin-left:6px;",
        disabled: "",
    }, "Join");
    private readonly _statusText: HTMLSpanElement = span({
        style: "font-size:smaller;color:var(--secondary-text);display:block;margin-top:6px;min-height:1.2em;",
    });
    private readonly _cancelButton: HTMLButtonElement = button({
        class: "cancelButton",
        style: "width:100%;margin-top:8px;",
    }, "Cancel");

    public readonly container: HTMLDivElement = div({ class: "prompt noSelection", style: "width: 320px;" },
        h2("Multiplayer"),
        p({ style: "font-size:smaller;margin:0 0 12px;color:var(--secondary-text);" },
            "Create a room with your current song or enter a friend's code.",
        ),
        HTML.details(HTML.summary("Server settings"), this._relayInput),
        label(this._listed," List publicly in the lobby"),
        this._createButton,
        div({ style: "display:flex;align-items:center;margin:12px 0;" },
            hr({ style: "flex:1;border-color:var(--ui-widget-border);" }),
            span({ style: "margin:0 8px;font-size:smaller;color:var(--secondary-text);" }, "or join existing"),
            hr({ style: "flex:1;border-color:var(--ui-widget-border);" }),
        ),
        div({ style: "display:flex;align-items:center;gap:6px;" },
            label({ style: "white-space:nowrap;font-size:smaller;" }, "Room Code"),
            this._codeInput,
            this._joinButton,
        ),
        HTML.details({open:true}, HTML.summary("Public rooms"),this._lobby),
        this._statusText,
        this._cancelButton,
    );

    private _prevOnStatusChange: (() => void) | null = null;

    constructor(private readonly _doc: SongDocument) {
        const mp = _doc.multiplayer;
        this._relayInput.value = mp.relayUrl;
        if (mp.recent.length) {
            const recent = HTML.details(HTML.summary("Recent Projects"));
            for (const project of mp.recent) {
                const open = button({style:"display:block;width:100%;margin-top:5px;overflow:hidden;text-overflow:ellipsis"},project.name);
                open.onclick = () => mp.joinRoom("", mp.relayUrl, project.id);
                recent.append(open);
            }
            this.container.insertBefore(recent,this._statusText);
        }
        this._prevOnStatusChange = mp.onStatusChange;

        // If already connected, show session UI and close immediately
        if (mp.status === "connected") {
            getOrCreateSessionUI(_doc).show();
            window.setTimeout(() => this._close(), 0);
            return;
        }

        this._refreshLobby();
        this._lobbyTimer = window.setInterval(() => this._refreshLobby(), 8000);
        this._codeInput.addEventListener("input", () => {
            const clean = this._codeInput.value.replace(VALID_CODE_CHARS, "").slice(0, 4);
            this._codeInput.value = clean;
            (this._joinButton as HTMLButtonElement).disabled = clean.length < 4;
        });

        this._createButton.addEventListener("click", this._onCreate);
        this._joinButton.addEventListener("click", this._onJoin);
        this._cancelButton.addEventListener("click", this._close);
        this.container.addEventListener("keydown", this._onKeyDown);

        // Temporarily wrap onStatusChange so we can detect connection and close
        getOrCreateSessionUI(_doc);
        this._prevOnStatusChange = mp.onStatusChange;
        mp.onStatusChange = () => {
            if (this._prevOnStatusChange) this._prevOnStatusChange();
            this._updateStatus();
            if (mp.status === "connected") {
                this._close();
            }
        };
        this._updateStatus();
    }

    private _lobbyTimer = 0;
    private async _refreshLobby(): Promise<void> {
        try {
            const response = await fetch("/rooms",{cache:"no-store"});
            const rooms: {code:string;title:string;count:number}[] = await response.json();
            this._lobby.replaceChildren();
            if (!rooms.length) this._lobby.textContent = "No public rooms yet.";
            for (const room of rooms) {
                const join = button({style:"display:block;width:100%;overflow:hidden;text-overflow:ellipsis;margin:4px 0"},
                    room.title+" · "+room.count+" here · "+room.code);
                join.onclick = () => this._doc.multiplayer.joinRoom(room.code, DEFAULT_RELAY);
                this._lobby.append(join);
            }
        } catch { this._lobby.textContent = "Lobby unavailable. Join by code instead."; }
    }

    private _updateStatus(): void {
        const mp = this._doc.multiplayer;
        if (mp.status === "connecting") {
            this._statusText.textContent = "Connecting\u2026";
            this._createButton.disabled = true;
            (this._joinButton as HTMLButtonElement).disabled = true;
        } else if (mp.status === "connected") {
            this._statusText.textContent = `Connected \u2014 Room ${mp.roomCode}`;
        } else {
            this._statusText.textContent = "";
            this._createButton.disabled = false;
            (this._joinButton as HTMLButtonElement).disabled = this._codeInput.value.length < 4;
        }
    }

    private _onCreate = (): void => {
        const relay = this._relayInput.value.trim() || DEFAULT_RELAY;
        this._doc.multiplayer.createRoom(relay,this._listed.checked,this._doc.song.title);
        this._updateStatus();
    }

    private _onJoin = (): void => {
        const code = this._codeInput.value.trim();
        const relay = this._relayInput.value.trim() || DEFAULT_RELAY;
        this._doc.multiplayer.joinRoom(code, relay);
        this._updateStatus();
    }

    private _onKeyDown = (e: KeyboardEvent): void => {
        if (e.keyCode === 27) this._close();
    }

    private _close = (): void => {
        if (this._doc.multiplayer.status !== "connected") this._doc.multiplayer.disconnect();
        this._doc.undo();
    }

    public cleanUp = (): void => {
        clearInterval(this._lobbyTimer);
        const mp = this._doc.multiplayer;
        // Restore the previous status change handler (owned by session UI)
        if (mp.onStatusChange !== this._prevOnStatusChange) {
            // We wrapped it; unwrap only if still our wrapper
            mp.onStatusChange = this._prevOnStatusChange;
        }
        this._createButton.removeEventListener("click", this._onCreate);
        this._joinButton.removeEventListener("click", this._onJoin);
        this._cancelButton.removeEventListener("click", this._close);
        this.container.removeEventListener("keydown", this._onKeyDown);
    }
}
