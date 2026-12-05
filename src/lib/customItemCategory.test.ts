import { describe, it, expect } from 'vitest';
import { guessCustomItemCategory, isCustomItemCategory } from './customItemCategory';

describe('自訂項目 column guess', () => {
  it('reads the usual CS wordings', () => {
    expect(guessCustomItemCategory('BBQ package補差額')).toBe('bbqHotpot');
    expect(guessCustomItemCategory('4位代燒員')).toBe('bbqHotpot');
    expect(guessCustomItemCategory('火鍋湯底加購')).toBe('bbqHotpot');
    expect(guessCustomItemCategory('Shisha 補差價')).toBe('shisha');
    expect(guessCustomItemCategory('到會補差額')).toBe('cater');
    expect(guessCustomItemCategory('額外飲品')).toBe('drinks');
    expect(guessCustomItemCategory('加時 1 小時')).toBe('rent');
    expect(guessCustomItemCategory('額外清潔費')).toBe('other');
    expect(guessCustomItemCategory('')).toBe('other');
  });
  it('validates stored values', () => {
    expect(isCustomItemCategory('cater')).toBe(true);
    expect(isCustomItemCategory('food')).toBe(false);
  });
});
