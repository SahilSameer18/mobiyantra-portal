import { getTodayIST } from '../../utils/dates.js';
import { Attendance } from './attendance.model.js';

const minuteMs = 60_000;
const dayMs = 86_400_000;

export function isPunchOutCutoffReached(now, date = getTodayIST(now)) {
  return now >= new Date(`${date}T23:59:00+05:30`);
}

export function closeMissedPunchOuts(now = new Date(), employeeId) {
  const today = getTodayIST(now);
  const lastDueDate = isPunchOutCutoffReached(now, today)
    ? today : getTodayIST(new Date(now.getTime() - dayMs));
  const filter = { date: { $lte: lastDueDate }, punchOutAt: null, punchInAt: { $lte: now } };
  if (employeeId) filter.employeeId = employeeId;

  // Use each record's cutoff when catching up after downtime. Keep late punches in order.
  const cutoff = {
    $dateFromString: { dateString: { $concat: ['$date', 'T23:59:00'] }, timezone: 'Asia/Kolkata' },
  };
  return Attendance.updateMany(filter, [{
    $set: {
      punchOutAt: { $max: ['$punchInAt', cutoff] },
      punchOutSource: 'automatic',
      updatedAt: now,
    },
  }], { updatePipeline: true, timestamps: false });
}

export function startAutoPunchOut() {
  let timer;
  let stopped = false;

  async function run() {
    try {
      await closeMissedPunchOuts();
    } catch {
      console.error('Could not close missed attendance punch-outs');
    } finally {
      if (!stopped) timer = setTimeout(run, minuteMs - Date.now() % minuteMs).unref();
    }
  }

  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
