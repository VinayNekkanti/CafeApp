import { rankCafes } from '../recommendation';
import { Cafe, CafeHours, StructuredPreferences } from '../../types';

const USER_LAT = 33.6405;
const USER_LON = -117.8443;

let nextId = 0;
function makeCafe(overrides: Partial<Cafe> = {}): Cafe {
  nextId += 1;
  return {
    id: `cafe-${nextId}`,
    name: `Cafe ${nextId}`,
    address: '123 Test St',
    latitude: USER_LAT,
    longitude: USER_LON,
    wifi_available: false,
    wifi_quality: null,
    image_url: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

/** Open every day, all day — deterministic regardless of when the test runs. */
const ALWAYS_OPEN: CafeHours[] = Array.from({ length: 7 }, (_, day) => ({
  id: `h-${day}`,
  cafe_id: 'ignored',
  day_of_week: day,
  opening_time: '00:00:00',
  closing_time: '23:59:00',
}));

/** No hours on file — getOpenStatus treats this as always closed, deterministically. */
const ALWAYS_CLOSED: CafeHours[] = [];

function rank(cafes: Cafe[], hoursByCafe: Record<string, CafeHours[]>, prefs?: StructuredPreferences) {
  return rankCafes(cafes, hoursByCafe, USER_LAT, USER_LON, prefs);
}

describe('rankCafes — hard filters', () => {
  it('excludes cafes without Wi-Fi when wifi_required is set', () => {
    const withWifi = makeCafe({ wifi_available: true, wifi_quality: 'Excellent' });
    const withoutWifi = makeCafe({ wifi_available: false });
    const results = rank(
      [withWifi, withoutWifi],
      { [withWifi.id]: ALWAYS_OPEN, [withoutWifi.id]: ALWAYS_OPEN },
      { wifi_required: true }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([withWifi.id]);
  });

  it('excludes cafes farther than max_distance_miles', () => {
    const near = makeCafe({ latitude: USER_LAT, longitude: USER_LON });
    const far = makeCafe({ latitude: USER_LAT + 1, longitude: USER_LON + 1 }); // tens of miles away
    const results = rank(
      [near, far],
      { [near.id]: ALWAYS_OPEN, [far.id]: ALWAYS_OPEN },
      { max_distance_miles: 5 }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([near.id]);
  });

  it('excludes closed cafes when open_now_required is set', () => {
    const open = makeCafe();
    const closed = makeCafe();
    const results = rank(
      [open, closed],
      { [open.id]: ALWAYS_OPEN, [closed.id]: ALWAYS_CLOSED },
      { open_now_required: true }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([open.id]);
  });

  it('falls back to soft scoring instead of returning nothing when every cafe fails the hard filter', () => {
    const a = makeCafe({ wifi_available: false });
    const b = makeCafe({ wifi_available: false });
    const results = rank([a, b], { [a.id]: ALWAYS_OPEN, [b.id]: ALWAYS_OPEN }, { wifi_required: true });
    expect(results.length).toBe(2);
  });
});

describe('rankCafes — result count', () => {
  it('defaults to at most 3 results when max_results is unspecified', () => {
    const cafes = Array.from({ length: 5 }, () => makeCafe());
    const hours = Object.fromEntries(cafes.map((c) => [c.id, ALWAYS_OPEN]));
    const results = rank(cafes, hours);
    expect(results.length).toBe(3);
  });

  it('honors an explicit max_results count', () => {
    const cafes = Array.from({ length: 5 }, () => makeCafe());
    const hours = Object.fromEntries(cafes.map((c) => [c.id, ALWAYS_OPEN]));
    const results = rank(cafes, hours, { max_results: 2 });
    expect(results.length).toBe(2);
  });

  it('caps the requested count at the number of available cafes', () => {
    const cafes = [makeCafe(), makeCafe()];
    const hours = Object.fromEntries(cafes.map((c) => [c.id, ALWAYS_OPEN]));
    const results = rank(cafes, hours, { max_results: 10 });
    expect(results.length).toBe(2);
  });

  it('returns nothing for general_chat intent', () => {
    const cafes = [makeCafe(), makeCafe()];
    const hours = Object.fromEntries(cafes.map((c) => [c.id, ALWAYS_OPEN]));
    const results = rank(cafes, hours, { intent: 'general_chat' as any });
    expect(results).toEqual([]);
  });

  it('returns nothing when max_results is explicitly 0', () => {
    const cafes = [makeCafe()];
    const results = rank(cafes, { [cafes[0].id]: ALWAYS_OPEN }, { max_results: 0 });
    expect(results).toEqual([]);
  });
});

describe('rankCafes — sorting', () => {
  it('sort_by "distance" ranks the nearer cafe first', () => {
    const near = makeCafe({ latitude: USER_LAT, longitude: USER_LON });
    const far = makeCafe({ latitude: USER_LAT + 0.05, longitude: USER_LON + 0.05 });
    const results = rank(
      [far, near],
      { [near.id]: ALWAYS_OPEN, [far.id]: ALWAYS_OPEN },
      { sort_by: 'distance', max_results: 2 }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([near.id, far.id]);
  });

  it('sort_by "crowd" ranks the less-crowded cafe first using real numeric levels', () => {
    // student_crowd_level is always numeric (1-10) in production — this is what
    // actually exercises the fix, not the legacy Low/Moderate/Busy/Full strings.
    const quiet = makeCafe({ student_crowd_level: 2 });
    const packed = makeCafe({ student_crowd_level: 9 });
    const results = rank(
      [packed, quiet],
      { [quiet.id]: ALWAYS_OPEN, [packed.id]: ALWAYS_OPEN },
      { sort_by: 'crowd', max_results: 2 }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([quiet.id, packed.id]);
  });

  it('sort_by "crowd" still understands the legacy Low/Moderate/Busy/Full strings', () => {
    const quiet = makeCafe({ student_crowd_level: 'Low' as any });
    const packed = makeCafe({ student_crowd_level: 'Full' as any });
    const results = rank(
      [packed, quiet],
      { [quiet.id]: ALWAYS_OPEN, [packed.id]: ALWAYS_OPEN },
      { sort_by: 'crowd', max_results: 2 }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([quiet.id, packed.id]);
  });

  it('sort_by "quietness" ranks the higher-rated cafe first', () => {
    const loud = makeCafe({ avg_quietness: 1 });
    const quiet = makeCafe({ avg_quietness: 3 });
    const results = rank(
      [loud, quiet],
      { [loud.id]: ALWAYS_OPEN, [quiet.id]: ALWAYS_OPEN },
      { sort_by: 'quietness', max_results: 2 }
    );
    expect(results.map((r) => r.cafe.id)).toEqual([quiet.id, loud.id]);
  });

  it('ranks a cafe that wins on every dimension first by default', () => {
    const great = makeCafe({
      latitude: USER_LAT,
      longitude: USER_LON,
      wifi_available: true,
      wifi_quality: 'Excellent',
      avg_quietness: 3,
      avg_aesthetics: 5,
      student_crowd_level: 1,
    });
    const poor = makeCafe({
      latitude: USER_LAT + 0.1,
      longitude: USER_LON + 0.1,
      wifi_available: false,
      avg_quietness: 1,
      avg_aesthetics: 1,
      student_crowd_level: 10,
    });
    const results = rank(
      [poor, great],
      { [great.id]: ALWAYS_OPEN, [poor.id]: ALWAYS_CLOSED },
      { max_results: 2 }
    );
    expect(results[0].cafe.id).toBe(great.id);
  });
});
