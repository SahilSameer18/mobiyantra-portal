import { Types } from 'mongoose';
import { Employee } from '../employees/employee.model.js';
import { AuthSession } from './auth.model.js';

const syncIntervalMs = 60_000;

function loginStatusStages() {
  return [
    {
      $lookup: {
        from: AuthSession.collection.name,
        let: {
          accountId: '$_id',
          version: { $ifNull: ['$passwordVersion', 0] },
          active: { $eq: ['$status', 'active'] },
        },
        pipeline: [
          {
            $match: {
              expiresAt: { $gt: new Date() },
              $expr: { $and: [
                '$$active',
                { $eq: ['$employeeId', '$$accountId'] },
                { $eq: [{ $ifNull: ['$passwordVersion', 0] }, '$$version'] },
              ] },
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: 'validSessions',
      },
    },
    { $project: { isLoggedIn: 1, hasSession: { $gt: [{ $size: '$validSessions' }, 0] } } },
  ];
}

export async function syncLoginStatus(employeeId) {
  const _id = new Types.ObjectId(employeeId);
  const loginStatusSyncId = new Types.ObjectId();
  const options = { timestamps: false };
  try {
    const result = await Employee.updateOne({ _id }, { $set: { loginStatusSyncId } }, options);
    if (!result.matchedCount) return;

    const [employee] = await Employee.aggregate([{ $match: { _id } }, ...loginStatusStages()]);
    if (!employee) return;

    // Only the latest sync may publish its result when session changes overlap.
    await Employee.updateOne({ _id, loginStatusSyncId }, {
      $set: { isLoggedIn: employee.hasSession },
      $unset: { loginStatusSyncId: 1 },
    }, options);
  } catch {
    // Authentication uses the session itself. The next sweep can repair the display field.
    console.error('Could not sync account login status');
  }
}

export async function reconcileLoginStatuses() {
  const outdated = Employee.aggregate([
    ...loginStatusStages(),
    { $match: { $expr: { $ne: [{ $ifNull: ['$isLoggedIn', null] }, '$hasSession'] } } },
    { $project: { _id: 1 } },
  ]).cursor();

  for await (const { _id } of outdated) await syncLoginStatus(_id);
}

export function startLoginStatusSync() {
  async function run() {
    try {
      await reconcileLoginStatuses();
    } catch {
      console.error('Could not reconcile account login statuses');
    } finally {
      if (!stopped) timer = setTimeout(run, syncIntervalMs).unref();
    }
  }

  let stopped = false;
  let timer;
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
