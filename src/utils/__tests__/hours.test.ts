import { timeStringToMinutes, minutesToFormattedTime, getOpenStatus, formatWeeklyHours } from '../hours';
import { CafeHours } from '../../types';

function makeHours(day: number, opening: string, closing: string): CafeHours {
  return { id: `h-${day}`, cafe_id: 'cafe-1', day_of_week: day, opening_time: opening, closing_time: closing };
}

describe('timeStringToMinutes', () => {
  it('parses "HH:MM" format', () => {
    expect(timeStringToMinutes('7:30')).toBe(450);
  });

  it('parses "HH:MM:SS" format, ignoring seconds', () => {
    expect(timeStringToMinutes('19:00:00')).toBe(1140);
  });

  it('returns 0 for null, undefined, or non-string input', () => {
    expect(timeStringToMinutes(null)).toBe(0);
    expect(timeStringToMinutes(undefined)).toBe(0);
  });
});

describe('minutesToFormattedTime', () => {
  it('formats midnight and noon correctly', () => {
    expect(minutesToFormattedTime(0)).toBe('12 AM');
    expect(minutesToFormattedTime(720)).toBe('12 PM');
  });

  it('formats a PM time with minutes', () => {
    expect(minutesToFormattedTime(1140)).toBe('7 PM');
  });

  it('formats an AM time with a non-zero minute', () => {
    expect(minutesToFormattedTime(450)).toBe('7:30 AM');
  });
});

describe('getOpenStatus', () => {
  it('reports hours unavailable when there are no hours at all', () => {
    const status = getOpenStatus([]);
    expect(status.isOpen).toBe(false);
    expect(status.statusText).toBe('Hours unavailable');
  });

  it('reports open with the correct closing time during business hours', () => {
    const hours = [makeHours(3, '08:00:00', '20:00:00')]; // Wednesday
    const wednesdayAt2pm = new Date('2026-12-09T14:00:00'); // a Wednesday, local time
    const status = getOpenStatus(hours, wednesdayAt2pm);
    expect(status.isOpen).toBe(true);
    expect(status.statusText).toBe('Open · Closes at 8 PM');
  });

  it('reports closed with today\'s opening time before hours start', () => {
    const hours = [makeHours(3, '08:00:00', '20:00:00')];
    const wednesdayAt6am = new Date('2026-12-09T06:00:00');
    const status = getOpenStatus(hours, wednesdayAt6am);
    expect(status.isOpen).toBe(false);
    expect(status.statusText).toBe('Closed · Opens at 8 AM');
  });

  it('looks ahead to tomorrow when closed for the rest of today', () => {
    const hours = [
      makeHours(3, '08:00:00', '20:00:00'), // Wednesday
      makeHours(4, '09:00:00', '17:00:00'), // Thursday
    ];
    const wednesdayAt9pm = new Date('2026-12-09T21:00:00'); // after close
    const status = getOpenStatus(hours, wednesdayAt9pm);
    expect(status.isOpen).toBe(false);
    expect(status.statusText).toBe('Closed · Opens tomorrow at 9 AM');
  });

  it('names the day when the next opening is more than a day away', () => {
    const hours = [makeHours(5, '09:00:00', '17:00:00')]; // only open Fridays
    const wednesdayAt9pm = new Date('2026-12-09T21:00:00'); // Wednesday
    const status = getOpenStatus(hours, wednesdayAt9pm);
    expect(status.isOpen).toBe(false);
    expect(status.statusText).toBe('Closed · Opens Friday at 9 AM');
  });
});

describe('formatWeeklyHours', () => {
  it('marks days with no entry as Closed and formats the rest', () => {
    const hours = [makeHours(1, '07:00:00', '15:30:00')]; // Monday only
    const week = formatWeeklyHours(hours);
    expect(week[0]).toEqual({ day: 'Sunday', hoursStr: 'Closed' });
    expect(week[1]).toEqual({ day: 'Monday', hoursStr: '7 AM - 3:30 PM' });
  });
});
