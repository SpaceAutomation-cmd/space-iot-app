"""Phase 2B: shift / daily report windows, time zones and the CSV export.

Windows, in the report time zone (default Asia/Kolkata, IST):
    shift_a 06:00-14:00   shift_b 14:00-22:00   shift_c 22:00-06:00 (next day)   daily 00:00-24:00
    custom: from / to (ISO-8601 with an offset), at most 31 days.

Time zones: the system IANA database (zoneinfo) when it has the zone. Windows Python ships without one
(it needs the optional `tzdata` package), so common zones with a fixed offset (no daylight saving) are
built in. Any other zone missing from the system answers 422 UNKNOWN_TIMEZONE instead of guessing.

CSV: one file, four sections (Report Header, Analog Summary, Pump Run-Hours, Alarm Summary), times as
DD/MM/YYYY HH:mm:ss in the report time zone. Every text cell starting with = + - @ TAB or CR is prefixed
with ' so a spreadsheet never runs it as a formula (CSV injection); numbers are written as numbers.
"""
from __future__ import annotations

import csv
import io
from datetime import date, datetime, time, timedelta, timezone, tzinfo
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

REPORT_MODES = ("shift_a", "shift_b", "shift_c", "daily", "custom")
SHIFTS = {"shift_a": (6, 8), "shift_b": (14, 8), "shift_c": (22, 8), "daily": (0, 24)}   # start hour, length (h)
MODE_LABELS = {"shift_a": "Shift A (06:00-14:00)", "shift_b": "Shift B (14:00-22:00)", "shift_c": "Shift C (22:00-06:00)",
               "daily": "Daily (00:00-24:00)", "custom": "Custom range"}
MAX_REPORT_RANGE = timedelta(days=31)
DEFAULT_TIMEZONE = "Asia/Kolkata"
FIXED_ZONES = {   # minutes east of UTC; zones without daylight saving only
    "UTC": 0, "Etc/UTC": 0, "GMT": 0,
    "Asia/Kolkata": 330, "Asia/Calcutta": 330, "Asia/Colombo": 330, "Asia/Kathmandu": 345, "Asia/Dhaka": 360,
    "Asia/Dubai": 240, "Asia/Muscat": 240, "Asia/Riyadh": 180, "Asia/Qatar": 180, "Asia/Kuwait": 180,
    "Asia/Karachi": 300, "Asia/Yangon": 390, "Asia/Bangkok": 420, "Asia/Jakarta": 420, "Asia/Ho_Chi_Minh": 420,
    "Asia/Singapore": 480, "Asia/Kuala_Lumpur": 480, "Asia/Shanghai": 480, "Asia/Manila": 480, "Asia/Tokyo": 540,
    "Africa/Nairobi": 180, "Africa/Lagos": 60,
}
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


class ReportProblem(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


def resolve_timezone(name: str) -> tzinfo:
    if not name or len(name) > 64:
        raise ReportProblem("UNKNOWN_TIMEZONE", "tz must be an IANA time zone such as Asia/Kolkata")
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        pass
    if name in FIXED_ZONES:
        return timezone(timedelta(minutes=FIXED_ZONES[name]), name)
    raise ReportProblem("UNKNOWN_TIMEZONE", f"Unknown time zone {name!r} (use an IANA name such as Asia/Kolkata)")


def report_window(mode: str, tz: tzinfo, *, day: date | None = None, start: datetime | None = None,
                  end: datetime | None = None, now: datetime) -> tuple[datetime, datetime, date]:
    """(windowStart, windowEnd) in UTC plus the report date (local)."""
    if mode not in REPORT_MODES:
        raise ReportProblem("INVALID_MODE", f"mode must be one of {', '.join(REPORT_MODES)}")
    if mode == "custom":
        if start is None or end is None:
            raise ReportProblem("INVALID_TIME", "mode=custom needs from and to")
        if start.tzinfo is None or end.tzinfo is None:
            raise ReportProblem("INVALID_TIME", "from and to must include a timezone (e.g. 2026-12-19T08:00:00Z)")
        if start >= end:
            raise ReportProblem("INVALID_TIME", "from must be before to")
        if end - start > MAX_REPORT_RANGE:
            raise ReportProblem("RANGE_TOO_LARGE", "A custom report covers at most 31 days")
        return start.astimezone(timezone.utc), end.astimezone(timezone.utc), start.astimezone(tz).date()
    day = day or now.astimezone(tz).date()
    hour, length = SHIFTS[mode]
    local_start = datetime.combine(day, time(hour), tzinfo=tz)
    # wall-clock end (24 h later for daily, next day 06:00 for shift_c), correct across DST changes
    local_end_naive = datetime.combine(day, time(hour)) + timedelta(hours=length)
    local_end = local_end_naive.replace(tzinfo=tz)
    return local_start.astimezone(timezone.utc), local_end.astimezone(timezone.utc), day


def fmt_local(dt: datetime | str | None, tz: tzinfo) -> str:
    """DD/MM/YYYY HH:mm:ss in the report time zone ('' for no time)."""
    if dt is None or dt == "":
        return ""
    if isinstance(dt, str):
        dt = datetime.fromisoformat(dt.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(tz).strftime("%d/%m/%Y %H:%M:%S")


def safe_cell(value: Any) -> Any:
    """CSV-injection guard: text that a spreadsheet would treat as a formula gets a leading quote."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, (int, float)):
        return value
    text = str(value)
    return "'" + text if text.startswith(FORMULA_PREFIXES) else text


def _num(v: Any, digits: int = 3) -> Any:
    return "" if v is None else round(float(v), digits) if not isinstance(v, bool) else v


def report_csv(report: dict[str, Any], tz: tzinfo) -> str:
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\r\n")

    def row(*cells: Any) -> None:
        w.writerow([safe_cell(c) for c in cells])

    p = report["project"]
    row("Report Header")
    row("Product", "SpaceIoT · Space Automation SCADA")
    row("Project", p.get("name"))
    row("Project ID", p.get("id"))
    row("Report", MODE_LABELS.get(report["mode"], report["mode"]))
    row("Time zone", report["timezone"])
    row("Window start", fmt_local(report["windowStart"], tz))
    row("Window end", fmt_local(report["windowEnd"], tz))
    row("Generated at", fmt_local(report["generatedAt"], tz))
    row()
    row("Analog Summary")
    row("Tag ID", "Name", "Unit", "Min", "Max", "Avg", "Last", "Samples", "GOOD", "UNCERTAIN", "BAD")
    for a in report["analogSummary"]:
        row(a["tagId"], a["name"], a.get("unit"), _num(a["min"]), _num(a["max"]), _num(a["avg"]), _num(a["last"]),
            a["samples"], a["goodSamples"], a["uncertainSamples"], a["badSamples"])
    row()
    row("Pump Run-Hours")
    row("Tag ID", "Name", "Period run-hours", "Period starts", "Total run-hours", "Total starts", "Running")
    for r in report["pumpRunHours"]:
        row(r["tagId"], r["name"], _num(r["periodRunHours"]), r["periodStarts"], _num(r["totalRunHours"]), r["totalStarts"],
            "RUNNING" if r["isRunning"] else "STOPPED")
    row()
    s = report["alarmSummary"]
    row("Alarm Summary")
    row("Total events", s["totalEvents"])
    row("Raised", s["raisedCount"])
    row("Acknowledged", s["ackCount"])
    row("Cleared", s["clearedCount"])
    row("Active unacknowledged (now)", s["activeUnackCount"])
    for sev, n in s["bySeverity"].items():
        row(f"Raised {sev}", n)
    row()
    row("Time", "Event", "Severity", "Type", "Tag", "Message", "Value", "User", "Note")
    for e in s["recentEvents"]:
        user = e.get("user") or {}
        row(fmt_local(e.get("ts"), tz), e.get("event"), e.get("severity"), e.get("type"), e.get("alias") or e.get("tagId"),
            e.get("message"), e.get("value"), user.get("name") if isinstance(user, dict) else None, e.get("note"))
    return buf.getvalue()


def count_events(events: Iterable[dict[str, Any]], severities: Iterable[str]) -> dict[str, Any]:
    by_sev = {s: 0 for s in severities}
    raised = ack = cleared = total = 0
    for e in events:
        total += 1
        kind = e.get("event")
        if kind == "RAISED":
            raised += 1
            if e.get("severity") in by_sev:
                by_sev[e["severity"]] += 1
        elif kind == "ACKNOWLEDGED":
            ack += 1
        elif kind == "CLEARED":
            cleared += 1
    return {"totalEvents": total, "raisedCount": raised, "ackCount": ack, "clearedCount": cleared, "bySeverity": by_sev}
