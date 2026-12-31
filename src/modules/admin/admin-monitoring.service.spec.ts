import {
  classifyAvailability,
  deriveIssues,
  type IssueInputs,
  type RecentSearch,
} from './admin-monitoring.service';

const at = (minutesAgo: number) =>
  new Date(Date.UTC(2026, 11, 31, 12, 0) - minutesAgo * 60_000);
const search = (
  success: boolean,
  httpStatus: number | null,
  minutesAgo: number,
): RecentSearch => ({
  success,
  httpStatus,
  createdAt: at(minutesAgo),
});

const base: IssueInputs = {
  recentSearches: [
    search(true, 200, 1),
    search(true, 200, 2),
    search(true, 200, 3),
  ],
  lastHour: { calls: 100, failed: 0 },
  rateLimited: 0,
  peakHour: { calls: 200, hour: '31/12 10 h' },
  tonight: '2026-12-31',
  anomalies: [],
  gatewayFailed: 0,
  gatewayStuck: 0,
  webhooksFailed: 0,
  webhooksStuck: 0,
  hourlyCallsWarn: 1000,
};

const codes = (input: Partial<IssueInputs>) =>
  deriveIssues({ ...base, ...input }).map((i) => i.code);

describe('deriveIssues', () => {
  it('no informa nada cuando todo anda bien', () => {
    expect(deriveIssues(base)).toEqual([]);
  });

  it('detecta el bloqueo cuando las últimas búsquedas dan 403', () => {
    const recentSearches = [0, 1, 2, 3].map((m) => search(false, 403, m));
    const issues = deriveIssues({ ...base, recentSearches });
    expect(issues[0]).toMatchObject({
      code: 'CLOUDBEDS_BLOCKED',
      severity: 'critical',
    });
  });

  it('distingue una caída (timeouts/5xx) de un bloqueo', () => {
    const recentSearches = [
      search(false, null, 0),
      search(false, 503, 1),
      search(false, null, 2),
    ];
    expect(codes({ recentSearches })).toEqual(['CLOUDBEDS_DOWN']);
  });

  it('no da por caído a Cloudbeds si la última búsqueda anduvo', () => {
    const recentSearches = [
      search(true, 200, 0),
      search(false, 403, 1),
      search(false, 403, 2),
      search(false, 403, 3),
    ];
    expect(codes({ recentSearches })).toEqual([]);
  });

  it('no alarma por una o dos fallas sueltas', () => {
    const recentSearches = [
      search(false, 403, 0),
      search(false, 403, 1),
      search(true, 200, 2),
    ];
    expect(codes({ recentSearches })).toEqual([]);
  });

  it('avisa por tasa de error alta sin corte total', () => {
    expect(codes({ lastHour: { calls: 50, failed: 20 } })).toEqual([
      'CLOUDBEDS_ERROR_RATE',
    ]);
    // Con pocas llamadas la tasa no es significativa.
    expect(codes({ lastHour: { calls: 5, failed: 4 } })).toEqual([]);
  });

  it('avisa por 429 y por volumen alto', () => {
    expect(codes({ rateLimited: 3 })).toEqual(['CLOUDBEDS_RATE_LIMITED']);
    expect(codes({ peakHour: { calls: 1500, hour: '28/12 15 h' } })).toEqual([
      'CLOUDBEDS_HIGH_VOLUME',
    ]);
  });

  it('avisa por disponibilidad sin alojamiento solo para esta noche', () => {
    const anomaly = (checkin: string) => ({
      propertyId: 'p1',
      propertyName: 'Joy Tower',
      checkin,
      totalAvailable: 5,
      kind: 'NO_ROOMS' as const,
      capturedAt: at(0).toISOString(),
    });
    expect(codes({ anomalies: [anomaly('2026-12-31')] })).toEqual([
      'AVAILABILITY_WITHOUT_LODGING',
    ]);
    expect(codes({ anomalies: [anomaly('2027-01-02')] })).toEqual([]);
  });

  it('ordena los críticos primero', () => {
    const issues = deriveIssues({
      ...base,
      webhooksFailed: 2,
      gatewayFailed: 1,
      rateLimited: 1,
    });
    expect(issues.map((i) => i.severity)).toEqual([
      'critical',
      'warning',
      'warning',
    ]);
    expect(issues[0].code).toBe('GATEWAY_BOOKINGS_FAILED');
  });
});

describe('classifyAvailability', () => {
  it('marca disponibilidad sin unidades', () => {
    expect(classifyAvailability(4, [])).toBe('NO_ROOMS');
  });

  it('marca cuando solo hay cocheras', () => {
    expect(
      classifyAvailability(9, [{ name: 'Cocheras', title: 'Cocheras' }]),
    ).toBe('ONLY_PARKING');
    expect(
      classifyAvailability(8, [
        { name: 'Cocheras Planta Baja', title: null },
        { name: 'Cocheras Subsuelo (Por Montavehiculos)', title: null },
      ]),
    ).toBe('ONLY_PARKING');
  });

  it('no marca si hay algún alojamiento o no hay disponibilidad', () => {
    expect(
      classifyAvailability(9, [
        { name: 'Cocheras' },
        { name: 'Monoambientes' },
      ]),
    ).toBeNull();
    expect(classifyAvailability(3, [{ name: 'SUITES' }])).toBeNull();
    expect(classifyAvailability(0, [])).toBeNull();
  });
});
