/**
 * Read-only report for the MAX_ON update (N-01). For EVERY valve it compares the saved status with the
 * last ON command, because an older board can leave the saved status at OFF while the valve is ON:
 *   on       reported ON, or sent ON with no OFF reported since. Same rules as the sweep in
 *            services/valveCommands.ts, so `goesOffAtUpdate` is what the new server will do;
 *   unknown  no proof either way: the board never confirmed an OFF. The new server sends these nothing;
 *   off      the board reported OFF after the last ON command (only counted).
 * Uses only `find` on the raw collections (no Mongoose model, no index build).
 */
import { MAX_VALVE_ON_MS, ValveOpState, knownOnSince, mayBeOn, needsOffTime, reportedOnAfterOff } from '../utils/valveOnTime';

/** Fields read from the `valves`, `manifolds` and `valvecommands` documents. */
interface Row {
  _id: unknown;
  manifoldId?: unknown;
  name?: string;
  valveNumber?: number;
  createdAt?: Date;
  operationalData?: ValveOpState;
}
/** The part of a MongoDB database this report uses. */
export interface ReadOnlyDb {
  collection(name: string): { find(filter: object, options?: object): { toArray(): Promise<Row[]> } };
}
interface BaseRow {
  manifold: string;
  manifoldName: string;
  valveNumber: number;
  /** Saved status; the board may never have reported it. */
  savedStatus: string;
  lastOnCommand: Date | null;
}
export interface OnRow extends BaseRow {
  /** The board has reported ON / FAULT. false: ON was sent, but the board never confirmed anything. */
  confirmedByBoard: boolean;
  onSince: Date | null;
  hoursOn: number | null;
  goesOffAtUpdate: boolean;
}
export interface UnknownRow extends BaseRow { reason: string }
export interface ValveOnReport { on: OnRow[]; unknown: UnknownRow[]; off: number }

const time = (v: unknown) => (v ? new Date(v as Date).getTime() : 0);

export async function listOnValves(db: ReadOnlyDb, now = Date.now()): Promise<ValveOnReport> {
  const valves = await db.collection('valves').find({}, { projection: { manifoldId: 1, valveNumber: 1, operationalData: 1 } }).toArray();
  const manifolds = await db.collection('manifolds').find({}, { projection: { manifoldId: 1, name: 1 } }).toArray();
  const byId = new Map(manifolds.map((m) => [String(m._id), m]));
  const report: ValveOnReport = { on: [], unknown: [], off: 0 };

  for (const v of valves) {
    const op = v.operationalData ?? {};
    const manifold = byId.get(String(v.manifoldId));
    if (!manifold) continue;   // orphaned record: the server has no board to send to
    // A FAILED command never left the server.
    const [last] = await db.collection('valvecommands')
      .find({ valveId: v._id, action: 'ON', status: { $ne: 'FAILED' } }, { sort: { createdAt: -1 }, limit: 1 }).toArray();
    const lastOn = Math.max(time(last?.createdAt), op.lastCommand?.action === 'ON' ? time(op.lastCommand.timestamp) : 0);
    const base: BaseRow = {
      manifold: String(manifold.manifoldId),
      manifoldName: manifold.name ?? '',
      valveNumber: v.valveNumber ?? 0,
      savedStatus: op.currentStatus ?? '-',
      lastOnCommand: lastOn ? new Date(lastOn) : null,
    };

    if (mayBeOn(op)) {
      const since = knownOnSince(op, last?.createdAt);
      report.on.push({
        ...base,
        confirmedByBoard: op.currentStatus === 'ON' || op.currentStatus === 'FAULT',
        onSince: since === undefined ? null : new Date(since),
        hoursOn: since === undefined ? null : Math.round((now - since) / 360_000) / 10,
        goesOffAtUpdate: op.autoOffAt
          ? time(op.autoOffAt) <= now
          : (needsOffTime(op) && reportedOnAfterOff(op)) || (since !== undefined && since + MAX_VALVE_ON_MS <= now),
      });
    } else if (Math.max(op.reportedStatus === 'OFF' ? time(op.reportedAt) : 0, time(op.siteCheckedAt)) > lastOn) {
      report.off += 1;
    } else {
      report.unknown.push({
        ...base,
        reason: lastOn ? 'an ON was sent and the board never confirmed an OFF after it' : 'the board never reported a status; no ON command on record',
      });
    }
  }
  report.on.sort((a, b) => Number(b.goesOffAtUpdate) - Number(a.goesOffAtUpdate) || (b.hoursOn ?? 0) - (a.hoursOn ?? 0));
  report.unknown.sort((a, b) => time(b.lastOnCommand) - time(a.lastOnCommand));
  return report;
}
