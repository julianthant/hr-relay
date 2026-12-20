export type PreflightRemedy = 'settings' | 'storage' | 'sessions' | 'credentials' | 'routes';

export function preflightRemedy(check: string): PreflightRemedy {
  switch (check) {
    case 'authority.health':
    case 'filesystem.health': return 'storage';
    case 'secrets.ucpath-sso': return 'credentials';
    case 'secrets.sharepoint-roster': return 'routes';
    default: return 'settings';
  }
}

export type RunCheckFix = Readonly<{ section: string; label: string; target?: string }> | null;

export const CURRENT_FISCAL_TARGET = 'annualDates.current';
export const DUO_SECURITY_TARGET = 'security.duo';

const at = (section: string, label: string, target: string): NonNullable<RunCheckFix> => ({ section, label, target });

export const RUN_CHECK_FIXES: Readonly<Record<string, RunCheckFix>> = Object.freeze({
  'runtime.compatibility': null,
  'browser.assets': null,
  'browser.duo-key': at('account', 'Fix', DUO_SECURITY_TARGET),
  'config.valid': null,
  'filesystem.health': null,
  'authority.health': null,
  'ports.available': null,
  'fiscal.current': at('general', 'Set fiscal year', CURRENT_FISCAL_TARGET),
  'secrets.ucpath-sso': at('account', 'Add password', 'protected.ucpathPassword'),
  'profile.identity': at('account', 'Set timekeeper name', 'profile.displayName'),
  'secrets.sharepoint-roster': null,
  'endpoint.ucpath.prod': null,
  'endpoint.crm.prod': null,
  'endpoint.onbase.prod': null,
  'endpoint.kuali.prod': null,
  'endpoint.servicenow.prod': null,
  'endpoint.i9.prod': null,
  'endpoint.new-kronos.prod': null,
  'endpoint.old-kronos.prod': null,
  'endpoint.sharepoint.prod': null,
  'provider.census': null,
  'provider.nominatim': null,
});

const UCSD_USERNAME_FIX = at('account', 'Add username', 'protected.ucpathUserId');

export function runCheckFix(check: string, summary?: string): RunCheckFix {
  if (check === 'secrets.ucpath-sso' && summary?.split('; ').includes('ucpathUserId: missing')) return UCSD_USERNAME_FIX;
  const fix = RUN_CHECK_FIXES[check];
  if (fix === undefined) throw new Error(`Run check "${check}" has no Settings mapping`);
  return fix;
}

export function runCheckForTarget(target: string | undefined): string | undefined {
  if (target === UCSD_USERNAME_FIX.target) return "secrets.ucpath-sso";
  return Object.entries(RUN_CHECK_FIXES).find(([, fix]) => fix !== null && fix.target === target)?.[0];
}
