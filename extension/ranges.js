// Sorted union of worked intervals, in seconds on the original video timeline.
export function addRange(ranges, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return;
  let low = 0,
    high = ranges.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (ranges[mid][1] < start) low = mid + 1;
    else high = mid;
  }
  let last = low;
  while (last < ranges.length && ranges[last][0] <= end) {
    start = Math.min(start, ranges[last][0]);
    end = Math.max(end, ranges[last][1]);
    last++;
  }
  ranges.splice(low, last - low, [start, end]);
}
