// Live alarm banner (top bar): visible on every view while any alarm is open.
// ACTIVE_UNACK flashes, ACTIVE_ACK is steady, CLEARED_UNACK has an amber outline.
import { alarmValueText, bannerAlarm, SEVERITIES, STATE_LABEL, type AlarmsState } from '../lib/alarms';
import { formatTime } from '../lib/format';

interface Props {
  alarms: AlarmsState;
  canAck: boolean;
  busy?: boolean;
  onAck: (alarmId: string) => void;
  onOpen: () => void;
}

export function AlarmBanner({ alarms, canAck, busy, onAck, onOpen }: Props) {
  const top = bannerAlarm(alarms);
  if (!top || alarms.counts.total === 0) return null;
  const unacked = top.state === 'ACTIVE_UNACK' || top.state === 'CLEARED_UNACK';
  const tone = top.state.toLowerCase().replace('_', '-');
  return (
    <div className={`alarm-banner alarm-banner-${tone} sev-${top.severity.toLowerCase()}`} role="alert" data-testid="alarm-banner"
         data-state={top.state}>
      <div className="alarm-counts" aria-label="Open alarms by severity">
        {SEVERITIES.map((s) => (
          <span key={s} className={`sev-chip sev-${s.toLowerCase()}${alarms.counts.bySeverity[s] ? '' : ' sev-zero'}`}
                data-testid={`banner-count-${s}`} title={`${alarms.counts.unackedBySeverity[s]} unacknowledged`}>
            {s} {alarms.counts.bySeverity[s]}
          </span>
        ))}
      </div>
      <div className="alarm-top grow">
        <span className={`sev-chip sev-${top.severity.toLowerCase()}`}>{top.severity}</span>
        <span className="alarm-state-label" data-testid="banner-state">{STATE_LABEL[top.state]}</span>
        <b data-testid="banner-message">{top.message}</b>
        <span className="muted" data-testid="banner-value">{alarmValueText(top)}</span>
        <span className="muted small" data-testid="banner-time">{formatTime(top.raisedAt)}</span>
        {top.simulation && <span className="sev-chip sim-chip">SIM</span>}
      </div>
      {unacked && (
        <button className="btn btn-ack" onClick={() => onAck(top.id)} disabled={!canAck || busy} data-testid="banner-ack"
                title={canAck ? 'Acknowledge this alarm' : 'Your role in this project cannot acknowledge alarms (operator, engineer or owner)'}>
          Ack
        </button>
      )}
      <button className="btn" onClick={onOpen} data-testid="banner-open">
        Alarms &amp; Events{alarms.counts.unacked ? ` (${alarms.counts.unacked} unacked)` : ''}
      </button>
    </div>
  );
}
