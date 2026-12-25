import { describe, expect, it } from 'vitest';
import { appendOrder, betweenOrder, dropOrder, prependOrder, sortByOrder } from './order';

const item = (sortOrder: number, createdAt = 0): { sortOrder: number; createdAt: Date } => ({
  sortOrder,
  createdAt: new Date(createdAt),
});

describe('sortByOrder', () => {
  it('orders by sortOrder ascending', () => {
    expect(sortByOrder([item(3), item(1), item(2)]).map((i) => i.sortOrder)).toEqual([1, 2, 3]);
  });

  it('breaks sortOrder ties by insertion order', () => {
    const [a, b] = sortByOrder([item(0, 2000), item(0, 1000)]);
    expect(a.createdAt.getTime()).toBe(1000);
    expect(b.createdAt.getTime()).toBe(2000);
  });
});

describe('betweenOrder', () => {
  it('is 1 in an empty list', () => {
    expect(betweenOrder(undefined, undefined)).toBe(1);
  });

  it('steps past the edges', () => {
    expect(betweenOrder(undefined, 5)).toBe(4);
    expect(betweenOrder(5, undefined)).toBe(6);
  });

  it('is the midpoint between neighbours', () => {
    expect(betweenOrder(1, 2)).toBe(1.5);
  });
});

describe('appendOrder', () => {
  it('goes one past the max', () => {
    expect(appendOrder([item(4), item(9), item(2)])).toBe(10);
    expect(appendOrder([])).toBe(1);
  });
});

describe('prependOrder', () => {
  it('goes one before the min', () => {
    expect(prependOrder([item(4), item(9), item(2)])).toBe(1);
    expect(prependOrder([])).toBe(1);
  });
});

describe('dropOrder', () => {
  // The list as it reads AFTER the move - the moved item already sits at the
  // probed index, so its own sortOrder is ignored and the neighbours' are read.
  const list = [item(1), item(2), item(3)];
  it('reads the neighbours around the drop slot', () => {
    expect(dropOrder(list, 0)).toBe(1); // before 2 (index 0 is the moved item)
    expect(dropOrder(list, 1)).toBe(2); // between 1 and 3
    expect(dropOrder(list, 2)).toBe(3); // after 2
  });
});
