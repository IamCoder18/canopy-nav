import { describe, it, expect } from 'vitest';
import { decodePlusCode } from '../src/search/pluscode';

describe('decodePlusCode', () => {
  it('decodes 10-char full Plus Codes (e.g. 85633Q6G+2H)', () => {
    const res = decodePlusCode('85633Q6G+2H');
    expect(res).not.toBeNull();
    expect(res!.lat).toBeCloseTo(34.0600625, 6);
    expect(res!.lon).toBeCloseTo(-118.2235625, 6);
    expect(res!.label).toBe('85633Q6G+2H');
  });

  it('decodes 8-char and 11-char full codes and padded codes, case-insensitively', () => {
    const eight = decodePlusCode('  85633q6g+  ');
    expect(eight).not.toBeNull();
    expect(eight!.label).toBe('85633Q6G+');
    expect(eight!.lat).toBeCloseTo(34.06125, 4);
    expect(eight!.lon).toBeCloseTo(-118.22375, 4);

    const eleven = decodePlusCode('85633Q6G+2H3');
    expect(eleven).not.toBeNull();
    expect(eleven!.label).toBe('85633Q6G+2H3');
    expect(eleven!.lat).toBeCloseTo(34.0600125, 6);
    expect(eleven!.lon).toBeCloseTo(-118.223578125, 6);

    const padded = decodePlusCode('85630000+');
    expect(padded).not.toBeNull();
    expect(padded!.label).toBe('85630000+');
    expect(padded!.lat).toBeCloseTo(34.5, 4);
    expect(padded!.lon).toBeCloseTo(-118.5, 4);
  });

  it('recovers 4-char and 6-char short Plus Codes relative to ref', () => {
    // Near Los Angeles: [-118.22, 34.06]
    const short4 = decodePlusCode('3Q6G+2H', [-118.22, 34.06]);
    expect(short4).not.toBeNull();
    expect(short4!.label).toBe('85633Q6G+2H');
    expect(short4!.lat).toBeCloseTo(34.0600625, 6);
    expect(short4!.lon).toBeCloseTo(-118.2235625, 6);

    const short6 = decodePlusCode('633Q6G+2H', [-118.22, 34.06]);
    expect(short6).not.toBeNull();
    expect(short6!.label).toBe('85633Q6G+2H');

    // Near boundary where ref is at 34.99 N and short code is at .06 N -> snaps to 35 N
    const boundary = decodePlusCode('3Q6G+2H', [-118.22, 34.99]);
    expect(boundary).not.toBeNull();
    expect(boundary!.lat).toBeCloseTo(35.0600625, 6);
    expect(boundary!.lon).toBeCloseTo(-118.2235625, 6);
  });

  it('returns null for short codes without ref and for invalid inputs', () => {
    expect(decodePlusCode('3Q6G+2H')).toBeNull();
    expect(decodePlusCode('')).toBeNull();
    expect(decodePlusCode('Calgary')).toBeNull();
    expect(decodePlusCode('23+45', [-114, 51])).toBeNull(); // too short before +
    expect(decodePlusCode('85633Q6G+2')).toBeNull(); // single char after +
    expect(decodePlusCode('85633Q6G+2H+3')).toBeNull(); // multiple +
    expect(decodePlusCode('ZZ633Q6G+2H')).toBeNull(); // invalid alphabet
    expect(decodePlusCode('00000000+')).toBeNull(); // invalid all-zeros padding
    expect(decodePlusCode('3Q6G+2H', [NaN, 51])).toBeNull();
  });
});
