// Interactive schedule picker that writes a 5-field cron expression, with a
// plain-language summary and the next run times. Custom cron stays available.
import { useEffect, useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Mode = "none" | "interval" | "daily" | "weekly" | "monthly" | "custom";

const DAYS = [
  { value: 1, short: "Mon", long: "Monday" },
  { value: 2, short: "Tue", long: "Tuesday" },
  { value: 3, short: "Wed", long: "Wednesday" },
  { value: 4, short: "Thu", long: "Thursday" },
  { value: 5, short: "Fri", long: "Friday" },
  { value: 6, short: "Sat", long: "Saturday" },
  { value: 0, short: "Sun", long: "Sunday" },
];
const MINUTE_STEPS = [5, 10, 15, 20, 30];
const DAY_SETS: { label: string; days: number[] }[] = [
  { label: "Mon / Wed / Fri", days: [1, 3, 5] },
  { label: "Tue / Thu", days: [2, 4] },
  { label: "Weekdays", days: [1, 2, 3, 4, 5] },
  { label: "Weekends", days: [0, 6] },
];
function sameDays(a: number[], b: number[]) {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];
const SELECT = "h-9 rounded-md border border-input bg-transparent px-2 text-sm";

// ---------------------------------------------------------------------------
// Cron parsing (standard 5 fields: minute hour day-of-month month day-of-week)
// ---------------------------------------------------------------------------

interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseField(text: string, index: number): Set<number> {
  const [min, max] = RANGES[index]!;
  const names = index === 3 ? MONTH_NAMES : index === 4 ? DOW_NAMES : null;
  const toNumber = (token: string) => {
    const lower = token.toLowerCase();
    if (names && names.includes(lower)) return names.indexOf(lower) + (index === 3 ? 1 : 0);
    if (!/^\d+$/.test(token)) throw new Error(`"${token}" is not a number`);
    return Number(token);
  };
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in "${part}"`);
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      const [a, b] = rangePart!.split("-");
      start = toNumber(a!);
      end = b === undefined ? (stepPart === undefined ? start : max) : toNumber(b);
    }
    if (start < min || end > max || start > end) throw new Error(`"${part}" is outside ${min}-${max}`);
    for (let v = start; v <= end; v += step) values.add(index === 4 && v === 7 ? 0 : v);
  }
  return values;
}

export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("A cron expression has 5 fields: minute hour day month weekday");
  const sets = fields.map((field, i) => parseField(field, i));
  return {
    minute: sets[0]!,
    hour: sets[1]!,
    dom: sets[2]!,
    month: sets[3]!,
    dow: sets[4]!,
    domAny: fields[2] === "*",
    dowAny: fields[4] === "*",
  };
}

/** Wall-clock parts of an instant in a time zone. */
function partsIn(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  return (date: Date) => {
    const out: Record<string, string> = {};
    for (const part of format.formatToParts(date)) out[part.type] = part.value;
    return {
      minute: Number(out.minute),
      hour: Number(out.hour),
      day: Number(out.day),
      month: Number(out.month),
      dow: DOW_NAMES.indexOf((out.weekday ?? "").toLowerCase().slice(0, 3)),
    };
  };
}

/** The next `count` run times, searching up to about 400 days ahead. */
export function nextRuns(expr: string, timeZone: string, count = 3, from = new Date()): Date[] {
  const cron = parseCron(expr);
  const parts = partsIn(timeZone);
  const runs: Date[] = [];
  let t = Math.ceil((from.getTime() + 1) / 60_000) * 60_000;
  const limit = t + 400 * 24 * 60 * 60_000;
  while (runs.length < count && t < limit) {
    const p = parts(new Date(t));
    const dayMatches =
      cron.domAny && cron.dowAny
        ? true
        : cron.domAny
          ? cron.dow.has(p.dow)
          : cron.dowAny
            ? cron.dom.has(p.day)
            : cron.dom.has(p.day) || cron.dow.has(p.dow);
    if (!cron.month.has(p.month) || !dayMatches) {
      t += ((23 - p.hour) * 60 + (60 - p.minute)) * 60_000; // jump to next local midnight
      continue;
    }
    if (!cron.hour.has(p.hour)) {
      t += (60 - p.minute) * 60_000; // jump to next hour
      continue;
    }
    if (cron.minute.has(p.minute)) runs.push(new Date(t));
    t += 60_000;
  }
  return runs;
}

// ---------------------------------------------------------------------------
// Simple modes <-> cron
// ---------------------------------------------------------------------------

interface SimpleState {
  mode: Mode;
  every: number;
  unit: "minutes" | "hours";
  time: string; // HH:MM
  dailyDays: "all" | "weekdays" | "weekends";
  weekDays: number[];
  monthDay: number;
  custom: string;
}

const DEFAULT_STATE: SimpleState = {
  mode: "none",
  every: 1,
  unit: "hours",
  time: "06:00",
  dailyDays: "all",
  weekDays: [1],
  monthDay: 1,
  custom: "",
};

function splitTime(time: string) {
  const [h, m] = time.split(":").map(Number);
  return { h: h ?? 0, m: m ?? 0 };
}

function toCron(state: SimpleState): string {
  const { h, m } = splitTime(state.time);
  switch (state.mode) {
    case "none":
      return "";
    case "interval":
      return state.unit === "minutes" ? `*/${state.every} * * * *` : state.every === 1 ? "0 * * * *" : `0 */${state.every} * * *`;
    case "daily": {
      const dow = state.dailyDays === "weekdays" ? "1-5" : state.dailyDays === "weekends" ? "0,6" : "*";
      return `${m} ${h} * * ${dow}`;
    }
    case "weekly": {
      const days = [...state.weekDays].sort((a, b) => a - b);
      return `${m} ${h} * * ${days.length ? days.join(",") : "1"}`;
    }
    case "monthly":
      return `${m} ${h} ${state.monthDay} * *`;
    case "custom":
      return state.custom.trim();
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Recognize the expressions the simple modes produce; anything else is custom. */
function fromCron(expr: string): SimpleState {
  const value = expr.trim();
  if (value === "") return { ...DEFAULT_STATE };
  const f = value.split(/\s+/);
  const base = { ...DEFAULT_STATE, custom: value };
  if (f.length !== 5) return { ...base, mode: "custom" };
  const [mi, ho, dom, mon, dow] = f as [string, string, string, string, string];
  let match: RegExpExecArray | null;
  if ((match = /^\*\/(\d+)$/.exec(mi)) && ho === "*" && dom === "*" && mon === "*" && dow === "*" && MINUTE_STEPS.includes(Number(match[1]))) {
    return { ...base, mode: "interval", unit: "minutes", every: Number(match[1]) };
  }
  if (mi === "0" && dom === "*" && mon === "*" && dow === "*") {
    if (ho === "*") return { ...base, mode: "interval", unit: "hours", every: 1 };
    if ((match = /^\*\/(\d+)$/.exec(ho)) && HOUR_STEPS.includes(Number(match[1]))) {
      return { ...base, mode: "interval", unit: "hours", every: Number(match[1]) };
    }
  }
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(ho) || mon !== "*") return { ...base, mode: "custom" };
  const time = `${pad(Number(ho))}:${pad(Number(mi))}`;
  if (Number(ho) > 23 || Number(mi) > 59) return { ...base, mode: "custom" };
  if (dom === "*") {
    if (dow === "*") return { ...base, mode: "daily", time, dailyDays: "all" };
    if (dow === "1-5") return { ...base, mode: "daily", time, dailyDays: "weekdays" };
    if (dow === "0,6" || dow === "6,0") return { ...base, mode: "daily", time, dailyDays: "weekends" };
    if (/^[0-6](,[0-6])*$/.test(dow)) return { ...base, mode: "weekly", time, weekDays: dow.split(",").map(Number) };
    return { ...base, mode: "custom" };
  }
  if (/^\d+$/.test(dom) && dow === "*" && Number(dom) >= 1 && Number(dom) <= 28) {
    return { ...base, mode: "monthly", time, monthDay: Number(dom) };
  }
  return { ...base, mode: "custom" };
}

function ordinal(n: number) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] ?? s[v] ?? s[0]!);
}

function describe(state: SimpleState): string {
  const time = state.time;
  switch (state.mode) {
    case "none":
      return "Not scheduled: prepare only, run it yourself";
    case "interval":
      return state.every === 1 ? `Every ${state.unit === "minutes" ? "minute" : "hour"}, on the hour` : `Every ${state.every} ${state.unit}`;
    case "daily":
      return state.dailyDays === "weekdays" ? `Weekdays at ${time}` : state.dailyDays === "weekends" ? `Weekends at ${time}` : `Every day at ${time}`;
    case "weekly": {
      const names = DAYS.filter((day) => state.weekDays.includes(day.value)).map((day) => day.long);
      if (names.length === 0) return `Every Monday at ${time}`;
      const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      return `Every ${list} at ${time}`;
    }
    case "monthly":
      return `On the ${ordinal(state.monthDay)} of every month at ${time}`;
    case "custom":
      return "Custom cron expression";
  }
}

function allTimeZones(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const zones = intl.supportedValuesOf ? intl.supportedValuesOf("timeZone") : [];
  return zones.includes(current) ? zones : [current, ...zones];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function SchedulePicker({
  value,
  onChange,
  timezone,
  onTimezoneChange,
}: {
  value: string;
  onChange: (cron: string) => void;
  timezone: string;
  onTimezoneChange: (zone: string) => void;
}) {
  const [state, setState] = useState<SimpleState>(() => fromCron(value));
  // A profile loaded from outside replaces the picker state.
  useEffect(() => {
    if (toCron(state) !== value.trim()) setState(fromCron(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const update = (patch: Partial<SimpleState>) => {
    const next = { ...state, ...patch };
    setState(next);
    onChange(toCron(next));
  };

  const cron = toCron(state);
  const preview = useMemo(() => {
    if (!cron) return { runs: [] as Date[], error: null as string | null };
    try {
      return { runs: nextRuns(cron, timezone, 3), error: null };
    } catch (error) {
      return { runs: [], error: error instanceof Error ? error.message : String(error) };
    }
  }, [cron, timezone]);
  const zones = useMemo(() => allTimeZones(timezone), [timezone]);
  const runFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        timeZone: timezone,
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    [timezone],
  );

  const MODES: { id: Mode; label: string }[] = [
    { id: "none", label: "No schedule" },
    { id: "interval", label: "Every few minutes / hours" },
    { id: "daily", label: "Daily" },
    { id: "weekly", label: "Specific days" },
    { id: "monthly", label: "Monthly" },
    { id: "custom", label: "Custom (cron)" },
  ];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="How often">
        {MODES.map((mode) => (
          <button
            key={mode.id}
            type="button"
            role="radio"
            aria-checked={state.mode === mode.id}
            onClick={() => update({ mode: mode.id, custom: mode.id === "custom" ? cron || state.custom || "0 6 * * *" : state.custom })}
            className={cn(
              "rounded-md border px-2.5 py-1 text-xs",
              state.mode === mode.id ? "border-foreground bg-foreground text-background" : "border-input text-muted-foreground hover:text-foreground",
            )}
          >
            {mode.label}
          </button>
        ))}
      </div>

      {state.mode === "interval" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Every</span>
          <select
            className={SELECT}
            value={state.every}
            onChange={(event) => update({ every: Number(event.target.value) })}
            aria-label="Interval"
          >
            {(state.unit === "minutes" ? MINUTE_STEPS : HOUR_STEPS).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <select
            className={SELECT}
            value={state.unit}
            onChange={(event) => {
              const unit = event.target.value as "minutes" | "hours";
              update({ unit, every: unit === "minutes" ? 15 : 1 });
            }}
            aria-label="Unit"
          >
            <option value="minutes">minutes</option>
            <option value="hours">hours</option>
          </select>
        </div>
      ) : null}

      {state.mode === "daily" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <select
            className={SELECT}
            value={state.dailyDays}
            onChange={(event) => update({ dailyDays: event.target.value as SimpleState["dailyDays"] })}
            aria-label="Which days"
          >
            <option value="all">Every day</option>
            <option value="weekdays">Weekdays (Mon–Fri)</option>
            <option value="weekends">Weekends (Sat–Sun)</option>
          </select>
          <span>at</span>
          <input type="time" className={SELECT} value={state.time} onChange={(event) => update({ time: event.target.value || "00:00" })} aria-label="Time" />
        </div>
      ) : null}

      {state.mode === "weekly" ? (
        <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span className="text-muted-foreground">Pick one or more days, or:</span>
          {DAY_SETS.map((set) => {
            const active = sameDays(state.weekDays, set.days);
            return (
              <button
                key={set.label}
                type="button"
                aria-pressed={active}
                onClick={() => update({ weekDays: [...set.days] })}
                className={cn(
                  "rounded-full border px-2 py-0.5",
                  active ? "border-foreground text-foreground" : "border-input text-muted-foreground hover:text-foreground",
                )}
              >
                {set.label}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <div className="flex gap-1" role="group" aria-label="Days of the week">
            {DAYS.map((day) => {
              const on = state.weekDays.includes(day.value);
              return (
                <button
                  key={day.value}
                  type="button"
                  aria-pressed={on}
                  aria-label={day.long}
                  onClick={() =>
                    update({
                      weekDays: on ? state.weekDays.filter((d) => d !== day.value) : [...state.weekDays, day.value],
                    })
                  }
                  className={cn(
                    "h-8 w-10 rounded-md border text-xs",
                    on ? "border-foreground bg-foreground text-background" : "border-input text-muted-foreground hover:text-foreground",
                  )}
                >
                  {day.short}
                </button>
              );
            })}
          </div>
          <span>at</span>
          <input type="time" className={SELECT} value={state.time} onChange={(event) => update({ time: event.target.value || "00:00" })} aria-label="Time" />
        </div>
        </div>
      ) : null}

      {state.mode === "monthly" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>On the</span>
          <select className={SELECT} value={state.monthDay} onChange={(event) => update({ monthDay: Number(event.target.value) })} aria-label="Day of the month">
            {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {ordinal(d)}
              </option>
            ))}
          </select>
          <span>at</span>
          <input type="time" className={SELECT} value={state.time} onChange={(event) => update({ time: event.target.value || "00:00" })} aria-label="Time" />
        </div>
      ) : null}

      {state.mode === "custom" ? (
        <div className="flex flex-col gap-1">
          <Input
            className={cn("font-mono", preview.error && "border-destructive")}
            value={state.custom}
            onChange={(event) => update({ custom: event.target.value })}
            placeholder="minute hour day month weekday, e.g. 30 7 * * 1-5"
            aria-label="Cron expression"
          />
          <span className="text-xs text-muted-foreground">
            Fields: minute (0–59) · hour (0–23) · day of month (1–31) · month (1–12) · weekday (0–6, Sun=0). <code>*</code> = any,{" "}
            <code>*/15</code> = every 15, <code>1-5</code> = range, <code>1,3</code> = list.
          </span>
        </div>
      ) : null}

      {state.mode !== "none" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Time zone</span>
          <select className={cn(SELECT, "max-w-64")} value={timezone} onChange={(event) => onTimezoneChange(event.target.value)} aria-label="Time zone">
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <div className="rounded-md border border-border bg-muted/30 px-2 py-1.5 text-xs" role="status">
        <div className="font-medium">{state.mode === "custom" && !preview.error && cron ? `Custom: ${cron}` : describe(state)}</div>
        {preview.error ? <div className="text-destructive">{preview.error}</div> : null}
        {preview.runs.length > 0 ? (
          <div className="text-muted-foreground">
            Next runs: {preview.runs.map((run) => runFormat.format(run)).join(" · ")}
            {state.mode !== "custom" ? <span> · cron <code>{cron}</code></span> : null}
          </div>
        ) : null}
        {cron && !preview.error && preview.runs.length === 0 ? (
          <div className="text-amber-600">This expression never runs within the next year.</div>
        ) : null}
      </div>
    </div>
  );
}

/** Plain-language summary of a cron expression, for lists. */
export function summarizeCron(expr: string): string {
  const state = fromCron(expr);
  return state.mode === "custom" ? `cron ${expr.trim()}` : describe(state);
}
