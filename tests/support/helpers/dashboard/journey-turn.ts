import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;
const RETRY_MS = 250;

function claimed(turn: DatabaseSync): boolean {
  try {
    turn.exec("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if (error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY) return false;
    throw error;
  }
}

export async function takeJourneyTurn(): Promise<() => void> {
  const turn = new DatabaseSync(join(tmpdir(), "journey-turn.db"), { timeout: 0 });
  while (!claimed(turn)) await new Promise(resolve => setTimeout(resolve, RETRY_MS));
  return () => { turn.close(); };
}
