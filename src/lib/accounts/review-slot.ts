const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

export function reviewSlot(now: Date, timeZone: string, schedule: { day: string; time: string }) {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format(now);
  const localDate = new Date(`${day}T00:00:00Z`);
  const weekday = (localDate.getUTCDay() + 6) % 7;
  const scheduledDay = weekdays.indexOf(schedule.day);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  localDate.setUTCDate(localDate.getUTCDate() - weekday);
  const slot = localDate.toISOString().slice(0, 10);
  const due = weekday > scheduledDay || (weekday === scheduledDay && time >= schedule.time);
  function at(offset: number) {
    const date = new Date(localDate);
    date.setUTCDate(date.getUTCDate() + scheduledDay + offset);
    return date.toISOString().slice(0, 10) + "T" + schedule.time;
  }
  return { slot, due, thisWeek: at(0), nextWeek: at(7) };
}
