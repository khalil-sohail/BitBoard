// One monotonic timestamp and one balance. No timer or retained request history.
export function requestBudget(capacity: number, perSecond: number, now = () => performance.now()) {
  let balance = capacity;
  let updatedAt = now();
  return () => {
    const time = now();
    balance = Math.min(capacity, balance + (time - updatedAt) * perSecond / 1000);
    updatedAt = time;
    if (balance < 1) return false;
    balance--;
    return true;
  };
}
