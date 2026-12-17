import { Song } from "../synth/synth";
import { mergeNotes } from "./MergeNotes";

export type RoomEvent =
    | { type: "chat"; text: string }
    | { type: "cursor"; area: string; channel: number; bar: number; x: number; y: number };

// Compare decoded channels, but keep the native song format for round trips.
export function mergeTracks(base: string, local: string, remote: string): string | null {
    if (local === base || local === remote) return remote;
    if (remote === base) return local;
    try {
        const before = new Song(base), mine = new Song(local), theirs = new Song(remote);
        const shape = (s: Song) => [s.pitchChannelCount, s.noiseChannelCount, s.modChannelCount,
            s.patternsPerChannel, s.barCount, s.beatsPerBar, s.patternInstruments, s.layeredInstruments].join(",");
        if (shape(before) !== shape(mine) || shape(before) !== shape(theirs)) return null;
        // Copy changes into the remote song only where its value still matches
        // the original. Keep pattern, instrument and filter objects intact.
        function mergeValue<T>(original: T, edited: T, current: T): T {
            const a = JSON.stringify(original), b = JSON.stringify(edited);
            if (a === b) return current;
            const c = JSON.stringify(current);
            if (a !== c && b !== c) throw new Error("Conflicting changes");
            return edited;
        }
        function mergeList<T>(original: T[], edited: T[], current: T[]): void {
            if (edited.length !== original.length || current.length !== original.length) {
                const result = mergeValue(original, edited, current);
                if (result !== current) current.splice(0, current.length, ...result);
                return;
            }
            for (let i = 0; i < current.length; i++) current[i] = mergeValue(original[i], edited[i], current[i]);
        }
        for (let i = 0; i < theirs.channels.length; i++) {
            const a = before.channels[i], b = mine.channels[i], c = theirs.channels[i];
            c.name = mergeValue(a.name,b.name,c.name);
            c.octave = mergeValue(a.octave,b.octave,c.octave);
            mergeList(a.bars,b.bars,c.bars);
            for (let j = 0; j < a.patterns.length; j++) {
                const original = a.patterns[j], edited = b.patterns[j], current = c.patterns[j];
                if (JSON.stringify(original) === JSON.stringify(edited)) continue;
                mergeList(original.instruments, edited.instruments, current.instruments);
                current.notes = mergeNotes(original.notes, edited.notes, current.notes, before.getChannelIsMod(i));
            }
            mergeList(a.instruments,b.instruments,c.instruments);
        }
        for (const key of Object.keys(before) as (keyof Song)[]) {
            if (key !== "channels") Reflect.set(theirs,key,mergeValue(before[key],mine[key],theirs[key]));
        }
        return theirs.toBase64String();
    } catch { return null; }
}

// Connects to the relay server (server/relay.js) and syncs song state.

export const DEFAULT_RELAY = location.host
    ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws"
    : "ws://localhost:8765";
const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 10000];
const VALID_ROOM_CODE = /^[0-9]{4}$/;
const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const DEFAULT_COLORS = ["#4A90D9","#E67E22","#2ECC71","#E74C3C","#9B59B6","#1ABC9C","#F39C12","#3498DB"];

export type MultiplayerStatus = "disconnected" | "connecting" | "connected";

export interface CommitInfo {
    id: string;
    hash: string;
    message: string;
    authorName: string;
    authorColor: string;
    timestamp: number;
    versionNumber: number;
}

export interface PeerInfo {
    host: boolean;
    canEdit: boolean;
    requesting: boolean;
    clientId: string;
    username: string;
    color: string;
}

export class MultiplayerClient {
    public projectId = "";
    public projectName = "";
    public listing = "";
    private _title = "";
    public onBranch?: (id:string, name:string) => void;
    public branch(name:string, commitId?:string): void {
        if (!this.canEdit || (!commitId && !this.privateTake)) return;
        this.control("branch",{name,commitId,songHash:commitId ? undefined : this._visible});
    }
    public projectUrl(id:string): string {
        const url = new URL(this.getRoomUrl());
        url.searchParams.delete("room");
        url.searchParams.set("project",id);
        return url.href;
    }
    public savedRevision = -1;
    public get saving(): boolean { return this.savedRevision < this._revision || !!this._pendingHash || !!this._inFlight; }
    public onProject?: () => void;
    public get self(): PeerInfo | undefined { return this._peers.find(p => p.clientId === this.clientId); }
    public get canEdit(): boolean { return !!this.self?.canEdit; }
    public get host(): boolean { return !!this.self?.host; }
    private _owner = "";
    private _key(id: string): string { return JSON.stringify(["ub-owner", this._relayUrl, id]); }
    public get recent(): {id:string; name:string}[] {
        try { return JSON.parse(localStorage.getItem("ub-recent:" + this._relayUrl) || "[]"); }
        catch { return []; }
    }
    private _project(msg: {projectId:string;projectName:string}): void {
        this.projectId = msg.projectId || "";
        this.projectName = msg.projectName || "";
        if (this.projectId && this.host) {
            localStorage.setItem(this._key(this.projectId), this._owner);
            const recent = [{id:this.projectId,name:this.projectName}, ...this.recent.filter(p => p.id !== this.projectId)];
            localStorage.setItem("ub-recent:" + this._relayUrl, JSON.stringify(recent.slice(0,20)));
        }
        this.onProject?.();
    }
    public control(type:"access"|"requestEdit"|"saveProject"|"listing"|"branch", data:object = {}): void {
        if (this._status === "connected") this._ws?.send(JSON.stringify({type,...data}));
    }
    private _roomCode: string | null = null;
    private _relayUrl: string = DEFAULT_RELAY;
    private _ws: WebSocket | null = null;
    private _status: MultiplayerStatus = "disconnected";
    private _reconnectAttempt: number = 0;
    private _reconnectTimer: number = 0;
    private _revision = 0;
    private _base = "";
    private _inFlight = "";
    public clientId = "";
    private _visible = "";
    private _editing = false;

    public setEditing(active: boolean): void {
        this._editing = active;
        if (!active && this._jamMode && this._status === "connected") {
            const latest = this._pendingHash || (!this._stale && this._inFlight) || this._base;
            if (this._visible !== latest) this._applyHash(latest);
        }
    }
    private _undo: [string, string][] = [];
    private _redo: [string, string][] = [];
    private _stale = false;
    public onEvent?: (event: RoomEvent & {clientId: string}) => void;

    public publish(event: RoomEvent): void {
        if (!this.canEdit || this._status !== "connected" || this._ws?.readyState !== WebSocket.OPEN) return;
        this._ws.send(JSON.stringify(event));
    }
    private _isApplyingRemote: boolean = false;
    private _memberCount: number = 0;
    private _isCreating: boolean = false;
    private _commits: CommitInfo[] = [];
    private _peers: PeerInfo[] = [];
    private _jamMode: boolean = true;
    private _username: string;
    private _color: string;
    private _sendUpdateTimer: number = 0;
    private _pendingHash: string = "";

    // Callbacks set by MultiplayerSessionUI
    public onStatusChange: (() => void) | null = null;
    public onCommitsUpdate: ((commits: CommitInfo[]) => void) | null = null;
    public onPeersUpdate: ((peers: PeerInfo[]) => void) | null = null;
    public onJamModeChange: ((jamMode: boolean) => void) | null = null;
    public onCommitConflict: ((latestCommit: CommitInfo) => void) | null = null;
    public onToast: ((message: string, action?: { label: string; fn: () => void }) => void) | null = null;

    constructor(
        private _getSongHash: () => string,
        private _applyRemoteHash: (hash: string) => void,
    ) {
        this._username = localStorage.getItem("mp_username") || "";
        this._color = localStorage.getItem("mp_color") || "";
        if (!this._username) this._username = "user-" + Math.floor(Math.random() * 900 + 100);
        if (!this._color || !COLOR_RE.test(this._color))
            this._color = DEFAULT_COLORS[Math.floor(Math.random() * DEFAULT_COLORS.length)];

        // Auto-join if URL contains ?room=1234
        const params = new URLSearchParams(window.location.search);
        const room = params.get("room");
        const relay = params.get("relay");
        const project = params.get("project");
        if (project && /^[a-f0-9]{48}$/.test(project)) {
            this.joinRoom("", relay || DEFAULT_RELAY, project);
        } else if (room && VALID_ROOM_CODE.test(room)) {
            this.joinRoom(room, relay || DEFAULT_RELAY);
        }
    }

    public get status(): MultiplayerStatus { return this._status; }
    public get roomCode(): string | null { return this._roomCode; }
    public get relayUrl(): string { return this._relayUrl; }
    public get memberCount(): number { return this._memberCount; }
    public get commits(): CommitInfo[] { return this._commits; }
    public get peers(): PeerInfo[] { return this._peers; }
    public get jamMode(): boolean { return this._jamMode; }
    public get username(): string { return this._username; }
    public get color(): string { return this._color; }

    public getRoomUrl(): string {
        if (!this._roomCode) return "";
        const url = new URL(window.location.href);
        url.search = "";
        if (this.projectId) url.searchParams.set("project", this.projectId);
        else url.searchParams.set("room", this._roomCode);
        if (this._relayUrl !== DEFAULT_RELAY) url.searchParams.set("relay", this._relayUrl);
        else url.searchParams.delete("relay");
        url.hash = "";
        return url.href;
    }

    public setIdentity(username: string, color: string): void {
        const trimmed = username.trim().slice(0, 24);
        if (trimmed) this._username = trimmed;
        if (COLOR_RE.test(color)) this._color = color;
        localStorage.setItem("mp_username", this._username);
        localStorage.setItem("mp_color", this._color);
        if (this._status === "connected" && this._ws) {
            this._ws.send(JSON.stringify({ type: "setIdentity", username: this._username, color: this._color }));
        }
    }

    public createRoom(relayUrl: string, listed = false, title = ""): void {
        this.disconnect();
        this._title = listed ? title || "Open session" : "";
        this._isCreating = true;
        this._roomCode = null;
        this._relayUrl = relayUrl;
        this._reconnectAttempt = 0;
        this._connect();
    }

    public joinRoom(roomCode: string, relayUrl: string, project = ""): void {
        if (!project && !VALID_ROOM_CODE.test(roomCode)) return;
        this.disconnect();
        this.projectId = project;
        this._roomCode = roomCode;
        this._relayUrl = relayUrl;
        this._reconnectAttempt = 0;
        this._connect();
    }

    public disconnect(): void {
        const url = new URL(location.href);
        if (url.searchParams.has("room") || url.searchParams.has("project")) {
            url.searchParams.delete("project");
            url.searchParams.delete("room");
            url.searchParams.delete("relay");
            history.replaceState(history.state, "", url.href);
        }
        this._previousHistory = null;
        this._takeBase = "";
        this.savedRevision = -1;
        this._owner = this.projectId = this.projectName = "";
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = 0;
        if (this._sendUpdateTimer) { clearTimeout(this._sendUpdateTimer); this._sendUpdateTimer = 0; }
        this._pendingHash = this._inFlight = this._base = "";
        this._visible = "";
        this._editing = false;
        this._jamMode = true;
        this._stale = false;
        this._isCreating = false;
        this._roomCode = null;
        this._commits = [];
        this._peers = [];
        if (this._ws) {
            this._ws.onopen = null;
            this._ws.onclose = null;
            this._ws.onerror = null;
            this._ws.onmessage = null;
            this._ws.close();
            this._ws = null;
        }
        this._memberCount = 0;
        this._setStatus("disconnected");
    }

    // Browser history contains other people's edits. Undo just our own delta.
    public stepHistory(redo: boolean): void {
        const source = redo ? this._redo : this._undo;
        const entry = source.pop();
        if (!entry) return;
        const [from, to] = entry;
        const result = mergeTracks(from, to, this._visible);
        if (!result) {
            this.onToast?.("That edit overlaps a newer change. Skipped it.");
            return;
        }
        (redo ? this._undo : this._redo).push([to, from]);
        this.sendUpdate(result, false);
        this._applyHash(this._visible);
    }

    public sendUpdate(hash: string, remember = true): void {
        if (this._isApplyingRemote || this._status !== "connected" || hash === this._visible) return;
        if (!this.canEdit) {
            this._applyHash(this._visible);
            this.onToast?.("Listening only. Request editing in the room panel.");
            return;
        }
        if (this.privateTake) {
            if (remember) {
                this._undo.push([hash,this._visible]);
                if (this._undo.length > 50) this._undo.shift();
                this._redo.length = 0;
            }
            this._visible = hash;
            return;
        }
        // The editor may be several revisions behind the room with Live off.
        // Publish only its new delta against the latest optimistic room copy.
        const latest = this._pendingHash || (!this._stale && this._inFlight) || this._base;
        const next = mergeTracks(this._visible, hash, latest);
        if (remember && next) {
            this._undo.push([hash, this._visible]);
            if (this._undo.length > 50) this._undo.shift();
            this._redo.length = 0;
        }
        this._visible = hash;
        if (!next) {
            this._conflict(hash);
            if (this._jamMode) this._applyHash(latest);
            return;
        }
        this._pendingHash = next === ((!this._stale && this._inFlight) || this._base) ? "" : next;
        this.onProject?.();
        this._flushSoon();
    }

    private _flushSoon(): void {
        if (!this._pendingHash || this._inFlight || this._sendUpdateTimer) return;
        this._sendUpdateTimer = window.setTimeout(() => {
            this._sendUpdateTimer = 0;
            if (!this._pendingHash || this._ws?.readyState !== WebSocket.OPEN) return;
            this._inFlight = this._pendingHash;
            this._pendingHash = "";
            this._ws.send(JSON.stringify({type: "update", revision: this._revision, songHash: this._inFlight}));
        }, 65);
    }

    private _conflict(local: string): void {
        this.onToast?.("Overlapping edits. Your change wasn't shared.", {
            label: "Open my copy", fn: () => window.open(location.pathname + "#" + local, "_blank"),
        });
    }

    private _receiveEdit(remote: string): void {
        const local = this._pendingHash || (this._stale ? "" : this._inFlight) || this._base;
        const merged = mergeTracks(this._base, local, remote);
        if (this._inFlight) this._stale = true;
        this._base = remote;
        this.onProject?.();
        this._pendingHash = merged && merged !== remote ? merged : "";
        if (!merged) this._conflict(this._visible);
        if (this._jamMode && !this._editing && this._visible !== (merged || remote)) this._applyHash(merged || remote);
        this._flushSoon();
    }

    public commit(message: string = ""): void {
        if (!this._jamMode || this._status !== "connected" || !this._ws) return;
        if (this._inFlight || this._pendingHash) {
            this.onToast?.("Still syncing. Save again in a moment.");
            return;
        }
        this._ws.send(JSON.stringify({ type: "commit", revision: this._revision, message }));
    }

    private _takeBase = "";
    private _previousHistory: [[string,string][], [string,string][]] | null = null;
    public get privateTake(): boolean { return !!this._takeBase; }

    public beginTake(): void {
        if (!this.canEdit || !this._jamMode || this.privateTake) return;
        if (this._pendingHash || this._inFlight) {
            this.onToast?.("Wait for your last edit to sync first.");
            return;
        }
        this._takeBase = this._visible;
        this._previousHistory = [this._undo,this._redo];
        this._undo = [];
        this._redo = [];
        this.toggleJamMode();
    }

    public finishTake(share: boolean): void {
        if (!this.privateTake || !this.canEdit) return;
        const result = share ? mergeTracks(this._takeBase,this._visible,this._base) : this._base;
        if (!result) {
            this.onToast?.("This take conflicts with the room. Your take is still private.", {
                label:"Open copy", fn: () => window.open(location.pathname + "#" + this._visible,"_blank"),
            });
            return;
        }
        [this._undo,this._redo] = this._previousHistory!;
        this._previousHistory = null;
        this._takeBase = "";
        this._visible = this._base;
        this._jamMode = true;
        this.sendUpdate(result);
        this._applyHash(result);
        this.onJamModeChange?.(true);
    }

    public toggleJamMode(): void {
        this._jamMode = !this._jamMode;
        if (this._jamMode) this._applyHash(this._pendingHash || (!this._stale && this._inFlight) || this._base);
        this.onJamModeChange?.(this._jamMode);
    }

    public restoreVersion(commitId: string): void {
        if (this._status !== "connected" || !this._ws) return;
        this._ws.send(JSON.stringify({ type: "restoreVersion", commitId, revision:this._revision }));
    }

    private _setStatus(s: MultiplayerStatus): void {
        if (this._status === s) return;
        this._status = s;
        if (this.onStatusChange) this.onStatusChange();
    }

    private _connect(): void {
        if (!this._isCreating && !this._roomCode && !this.projectId) return;
        this._setStatus("connecting");
        try {
            this._ws = new WebSocket(this._relayUrl);
        } catch {
            this.disconnect();
            this.onToast?.("Check the server address.");
            return;
        }
        this._ws.onopen = () => {
            const identity = { username: this._username, color: this._color };
            if (this._isCreating && this._roomCode === null) {
                this._ws!.send(JSON.stringify({ type: "create", listed:!!this._title, title:this._title, songHash: this._getSongHash(), ...identity }));
            } else {
                this._owner = localStorage.getItem(this._key(this.projectId || this._roomCode!)) || "";
                this._ws!.send(JSON.stringify({ type: "join", roomCode: this._roomCode, projectId:this.projectId, owner:this._owner, ...identity }));
            }
        };
        this._ws.onmessage = (e: MessageEvent) => this._handleMessage(e.data);
        this._ws.onerror = () => {};
        this._ws.onclose = () => {
            this._ws = null;
            this.onToast?.("Lost connection. Reconnecting…");
            this._memberCount = 0;
            this._setStatus("disconnected");
            this._scheduleReconnect();
        };
    }

    private _applyHash(hash: string): void {

        this._visible = hash;
        this._isApplyingRemote = true;
        try { this._applyRemoteHash(hash); } finally { this._isApplyingRemote = false; }
    }

    private _handleMessage(raw: string): void {
        let msg: any;
        try { msg = JSON.parse(raw); } catch { return; }

        switch (msg.type) {
            case "created":
            case "joined": {
                if (msg.type === "created") {
                    if (typeof msg.roomCode !== "string" || !VALID_ROOM_CODE.test(msg.roomCode)) return;
                    this._roomCode = msg.roomCode;
                    this._isCreating = false;
                }
                this._roomCode = msg.roomCode;
                if (msg.owner) this._owner = msg.owner;
                this._reconnectAttempt = 0;
                this._undo.length = this._redo.length = 0;
                this.clientId = msg.clientId;
                this._revision = msg.revision;
                this._pendingHash = this._inFlight = "";
                this._stale = false;
                const resuming = !!this._base && msg.type === "joined";
                const previous = this._base;
                this._base = msg.liveHash;
                this._memberCount = (msg.memberCount as number) | 0;
                this._commits = Array.isArray(msg.commits) ? msg.commits : [];
                this._peers = Array.isArray(msg.peers) ? msg.peers : [];
                if (this.host) localStorage.setItem(this._key(msg.roomCode), this._owner);
                this.listing = msg.listing || "";
                this.savedRevision = msg.revision;
                if (!this.canEdit) {
                    if (this.privateTake) this._conflict(this._visible);
                    this._previousHistory = null;
                    this._takeBase = "";
                    this._jamMode = true;
                }
                this._project(msg);
                this._setStatus("connected");
                if (resuming && this.canEdit) {
                    this._base = previous;
                    this._pendingHash = this._jamMode ? this._getSongHash() : "";
                    this._receiveEdit(msg.liveHash);
                } else if (msg.type === "joined") {
                    this._applyHash(msg.liveHash);
                } else {
                    this._visible = msg.liveHash;
                }
                if (this.onCommitsUpdate) this.onCommitsUpdate(this._commits);
                if (this.onPeersUpdate) this.onPeersUpdate(this._peers);
                if (this.onJamModeChange) this.onJamModeChange(this._jamMode);
                break;
            }
            case "listing":
                this.listing = msg.listing;
                this.onProject?.();
                break;
            case "branched": {
                const id = msg.projectId, name = msg.projectName;
                localStorage.setItem(this._key(id),msg.owner);
                const recent = [{id,name}, ...this.recent.filter(p => p.id !== id)];
                localStorage.setItem("ub-recent:" + this._relayUrl,JSON.stringify(recent.slice(0,20)));
                if (msg.fromTake && this.privateTake && this._visible === this._getSongHash()) {
                    this.onToast?.("Branch saved. Discard the private take to return to the room.");
                }
                this.onBranch?.(id,name);
                break;
            }
            case "saved":
                this.savedRevision = msg.revision;
                this._project(msg);
                break;
            case "access":
                if (this.privateTake) this._conflict(this._visible);
                this._previousHistory = null;
                this._takeBase = "";
                this._revision = msg.revision;
                this._base = msg.songHash;
                this._pendingHash = this._inFlight = "";
                this._stale = false;
                this._undo.length = this._redo.length = 0;
                this._jamMode = true;
                this._applyHash(msg.songHash);
                this.onJamModeChange?.(true);
                this.onToast?.(this.canEdit ? "Editing approved" : "Listening only");
                break;
            case "chat":
            case "cursor":
                this.onEvent?.(msg);
                break;
            case "accepted":
                this._revision = msg.revision;
                this._base = this._inFlight;
                this._inFlight = "";
                this._flushSoon();
                break;
            case "retry":
                this._stale = false;
                this._inFlight = "";
                this.onProject?.();
                this._flushSoon();
                break;
            case "update":
                this._revision = msg.revision;
                this._receiveEdit(msg.songHash);
                break;
            case "committed":
            case "restored": {
                const commit: CommitInfo = msg.commit;
                if (!commit || typeof commit.id !== "string") return;
                this._commits = [...this._commits, commit];
                if (this._commits.length > 50) this._commits = this._commits.slice(-50);
                const roomHash: string = msg.roomHash;
                this._revision = msg.revision;
                this._receiveEdit(roomHash);
                this.onCommitsUpdate?.(this._commits);
                if (this.canEdit) this.onToast?.(commit.authorName + " " + msg.type + " V" + commit.versionNumber);
                break;
            }
            case "commitConflict": {
                if (this.onCommitConflict) this.onCommitConflict(msg.latestCommit as CommitInfo);
                break;
            }
            case "memberUpdate": {
                this._memberCount = (msg.memberCount as number) | 0;
                this._peers = Array.isArray(msg.peers) ? msg.peers : this._peers;
                if (this.onStatusChange) this.onStatusChange();
                if (this.onPeersUpdate) this.onPeersUpdate(this._peers);
                break;
            }
            case "error": {
                if (this._status === "connecting") this.disconnect();
                this.onToast?.(String(msg.message));
                console.warn("Multiplayer server:", msg.message);
                break;
            }
        }
    }

    private _scheduleReconnect(): void {
        if (!this._roomCode && !this._isCreating && !this.projectId) return;
        const delay = RECONNECT_DELAYS[Math.min(this._reconnectAttempt, RECONNECT_DELAYS.length - 1)];
        this._reconnectAttempt++;
        this._reconnectTimer = window.setTimeout(() => this._connect(), delay) as unknown as number;
    }
}
