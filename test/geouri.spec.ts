import { describe, it, expect } from 'vitest';
import { parseGeoUri } from '../src/nav/geoUri';

describe('parseGeoUri', () => {
  it('parses bare geo:lat,lon coordinates into GeoJSON [lon, lat]', () => {
    expect(parseGeoUri('geo:51.0447,-114.0719')).toEqual({
      pos: [-114.0719, 51.0447],
    });
  });

  it('parses geo:lat,lon with zoom parameter', () => {
    expect(parseGeoUri('geo:51.0447,-114.0719?z=15')).toEqual({
      pos: [-114.0719, 51.0447],
    });
  });

  it('parses geo:lat,lon?q=lat,lon(Label) with decoded label', () => {
    expect(parseGeoUri('geo:51.0447,-114.0719?q=51.0447,-114.0719(Calgary+Tower)')).toEqual({
      pos: [-114.0719, 51.0447],
      label: 'Calgary Tower',
    });
  });

  it('parses geo:0,0?q=Place+Name as a free-text query without placeholder pos', () => {
    expect(parseGeoUri('geo:0,0?q=Calgary+Tower')).toEqual({
      query: 'Calgary Tower',
    });
  });

  it('parses geo:0,0?q=lat,lon as coordinates', () => {
    expect(parseGeoUri('geo:0,0?q=51.0447,-114.0719')).toEqual({
      pos: [-114.0719, 51.0447],
    });
  });

  it('supports percent-encoded labels, case-insensitive scheme, altitude, and RFC 5870 params', () => {
    expect(parseGeoUri('GEO:51.0447,-114.0719,1045;u=35?z=12')).toEqual({
      pos: [-114.0719, 51.0447],
    });
    expect(parseGeoUri('geo:0,0?q=51.0447,-114.0719(Calgary%20Tower)')).toEqual({
      pos: [-114.0719, 51.0447],
      label: 'Calgary Tower',
    });
    expect(parseGeoUri('geo:51.0447,-114.0719?q=coffee+shop')).toEqual({
      pos: [-114.0719, 51.0447],
      query: 'coffee shop',
    });
  });

  it('accepts boundary coordinates (-90..90, -180..180)', () => {
    expect(parseGeoUri('geo:-90,-180')).toEqual({ pos: [-180, -90] });
    expect(parseGeoUri('geo:90,180')).toEqual({ pos: [180, 90] });
    expect(parseGeoUri('geo:0,0')).toEqual({ pos: [0, 0] });
  });

  it('rejects out-of-bounds coordinates', () => {
    expect(parseGeoUri('geo:90.0001,0')).toBeNull();
    expect(parseGeoUri('geo:-91,10')).toBeNull();
    expect(parseGeoUri('geo:0,180.1')).toBeNull();
    expect(parseGeoUri('geo:0,-181')).toBeNull();
    expect(parseGeoUri('geo:0,0?q=95,-114')).toBeNull();
    expect(parseGeoUri('geo:0,0?q=51,-200(Bad)')).toBeNull();
  });

  it('strips #fragment suffixes and supports geo:?q=Place', () => {
    expect(parseGeoUri('geo:51.0447,-114.0719#pin')).toEqual({
      pos: [-114.0719, 51.0447],
    });
    expect(parseGeoUri('geo:0,0?q=Calgary+Tower#section')).toEqual({
      query: 'Calgary Tower',
    });
    expect(parseGeoUri('geo:?q=Calgary+Tower')).toEqual({
      query: 'Calgary Tower',
    });
    expect(parseGeoUri('geo:?q=51.0447,-114.0719(Calgary+Tower)#top')).toEqual({
      pos: [-114.0719, 51.0447],
      label: 'Calgary Tower',
    });
    expect(parseGeoUri('geo:?q=')).toBeNull();
    expect(parseGeoUri('geo:#only-fragment')).toBeNull();
  });

  it('rejects non-geo: strings and malformed URIs', () => {
    expect(parseGeoUri('')).toBeNull();
    expect(parseGeoUri('51.0447,-114.0719')).toBeNull();
    expect(parseGeoUri('https://maps.google.com/?q=51.0447,-114.0719')).toBeNull();
    expect(parseGeoUri('geo:')).toBeNull();
    expect(parseGeoUri('geo:not,coords')).toBeNull();
    expect(parseGeoUri('geo:51.0447')).toBeNull();
    expect(parseGeoUri('geo:0,0?q=')).toBeNull();
  });
});
