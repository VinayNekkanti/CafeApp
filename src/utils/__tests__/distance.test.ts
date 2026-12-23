import { calculateDistance, formatDistance, estimateWalkingTime, estimateDrivingTime } from '../distance';

describe('calculateDistance', () => {
  it('returns 0 for identical coordinates', () => {
    expect(calculateDistance(33.6405, -117.8443, 33.6405, -117.8443)).toBe(0);
  });

  it('matches the known straight-line distance between two UCI-area points', () => {
    // UCI (33.6405, -117.8443) to Costa Mesa (33.6411, -117.9187), ~4.3 miles apart.
    const miles = calculateDistance(33.6405, -117.8443, 33.6411, -117.9187);
    expect(miles).toBeGreaterThan(4.2);
    expect(miles).toBeLessThan(4.4);
  });

  it('is symmetric regardless of argument order', () => {
    const a = calculateDistance(33.6405, -117.8443, 33.7, -117.9);
    const b = calculateDistance(33.7, -117.9, 33.6405, -117.8443);
    expect(a).toBeCloseTo(b, 10);
  });
});

describe('formatDistance', () => {
  it('shows "Less than 500 ft" under 0.1 miles', () => {
    expect(formatDistance(0.05)).toBe('Less than 500 ft');
  });

  it('shows one decimal place in miles at or above 0.1', () => {
    expect(formatDistance(0.1)).toBe('0.1 mi');
    expect(formatDistance(2.456)).toBe('2.5 mi');
  });
});

describe('estimateWalkingTime', () => {
  it('assumes a 20 min/mile pace', () => {
    expect(estimateWalkingTime(1)).toBe(20);
    expect(estimateWalkingTime(0.25)).toBe(5);
  });

  it('rounds to the nearest minute', () => {
    expect(estimateWalkingTime(0.1)).toBe(2);
  });
});

describe('estimateDrivingTime', () => {
  it('assumes a 2.4 min/mile pace', () => {
    expect(estimateDrivingTime(5)).toBe(12);
  });

  it('never returns less than 1 minute for a nonzero distance', () => {
    expect(estimateDrivingTime(0.01)).toBe(1);
  });
});
