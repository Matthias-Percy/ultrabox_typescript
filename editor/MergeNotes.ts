import type { Note } from "../synth/synth";

// Notes in a pitched or drum pattern occupy one lane. Modulation patterns
// have a lane per modulator. A chord and its bend pins form a single edit.
export function mergeNotes(base: Note[], mine: Note[], room: Note[], mod: boolean): Note[] {
    const lane = (n: Note) => mod ? n.pitches[0] : 0;
    const index = (notes: Note[]) => new Map(notes.map(n => [lane(n) + "/" + n.start, n]));
    const original = index(base), edited = index(mine), result = index(room);
    for (const key of new Set([...original.keys(), ...edited.keys()])) {
        const a = JSON.stringify(original.get(key));
        const b = JSON.stringify(edited.get(key));
        if (a === b) continue;
        // This delta will be submitted after the current room revision.
        // For the same onset, the last submitted change wins.
        const note = edited.get(key);
        if (note) result.set(key, note);
        else result.delete(key);
    }
    const notes = Array.from(result.values()).sort((a,b) => a.start - b.start || lane(a) - lane(b));
    const end = new Map<number, number>();
    for (const note of notes) {
        if ((end.get(lane(note)) ?? 0) > note.start) throw new Error("Notes overlap");
        end.set(lane(note), note.end);
    }
    return notes;
}
