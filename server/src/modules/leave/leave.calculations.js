import { AppError } from "../../utils/AppError.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";

export const getAccruedPaidDays = ({ joinDate, asOfDate = getTodayIST() }) => {
  if (joinDate === null || joinDate === undefined || joinDate === "") {
    throw new AppError("Employee joining date is not set yet", 409);
  }
  if (!isDateOnly(joinDate) || !isDateOnly(asOfDate)) {
    throw new AppError("Provide valid joining and balance dates", 400);
  }
  if (asOfDate < joinDate) return 0;

  const [joinYear, joinMonth] = joinDate.split("-").map(Number);
  const [year, month] = asOfDate.split("-").map(Number);

  // One on joining, then one for each following calendar month's 1st.
  return 1 + (year - joinYear) * 12 + (month - joinMonth);
};

export const calculateLeaveBalance = ({
  joinDate,
  paidUsedDays,
  asOfDate = getTodayIST(),
}) => {
  // The service must supply verified approved paid usage, including history.
  if (!Number.isInteger(paidUsedDays) || paidUsedDays < 0) {
    throw new AppError("Provide verified approved paid-leave usage", 400);
  }

  const paidAccruedDays = getAccruedPaidDays({ joinDate, asOfDate });
  const paidAvailableDays = paidAccruedDays - paidUsedDays;

  if (paidAvailableDays < 0) {
    throw new AppError(
      "Approved paid usage exceeds accrued leave; check the records",
      409,
    );
  }

  return {
    asOfDate,
    paidAccruedDays,
    paidUsedDays,
    paidAvailableDays,
    permissionUnlimited: true,
    permissionPaid: false,
  };
};
