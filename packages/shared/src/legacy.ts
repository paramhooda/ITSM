/**
 * The classification the platform shipped before the catalog masters became
 * its defaults: 32 `ticket_category` keys and 42 `ticket_subcategory` keys.
 * They are no longer seeded (a fresh database never holds them); their keys
 * live on here so that
 *
 * - the seed's stamped upgrade (`seed/catalog/legacy.ts`) can find them on an
 *   installation that started before this change, deactivate the unused ones,
 *   gather the referenced ones under the `legacy` root and rewrite integration
 *   defaults from the old keys to the new;
 * - the opt-in remap command can move historical tickets onto the new tree;
 * - the demo and the tests can translate an old key when they still carry one.
 *
 * Two maps, kept apart because the namespaces overlap (`network` is a legacy
 * category, `power` a legacy subcategory) and because a legacy *pair* decides
 * the catalog by its subcategory (`network/switch` is Network › Switch Incident,
 * `network/vpn` is Network › VPN Incident), never by the category alone.
 *
 * The targets are the loaded defaults' keys: a `ticket_category` key of the
 * form `<root>__<slug>` and a `ticket_subcategory` key of the form `inc_NNNN`
 * (the incident master's id). Where the legacy node named a device class rather
 * than a symptom (`switch`, `vpn`, `wifi`), the target leaf is the catalog's
 * `Other`, the honest translation of "something about a switch".
 *
 * The eight AMC categories and their three leaves map to themselves: they stay
 * active under the platform root `amc_field` because the field module raises
 * preventive-maintenance requests under them.
 */

export interface LegacyCategoryTarget {
  /** The `ticket_category` key the legacy category becomes. */
  category: string;
}

export interface LegacySubcategoryTarget {
  /** The `ticket_category` key (the pair decides the catalog). */
  category: string;
  /** The `ticket_subcategory` key (an incident type). */
  subcategory: string;
}

/** The eight AMC categories kept active under the platform root `amc_field`. */
export const AMC_LEGACY_CATEGORY_KEYS = ['preventive_maintenance', 'breakdown_support', 'site_visit', 'hardware_support', 'network_support', 'server_support', 'inspection', 'health_check'] as const;
/** Their three leaves, kept with them. */
export const AMC_LEGACY_SUBCATEGORY_KEYS = ['scheduled_pm', 'emergency_visit', 'part_replacement'] as const;

export const LEGACY_CATEGORY_MAP: Record<string, LegacyCategoryTarget> = {
  // NOC
  network: { category: 'network__lan_incident' },
  server: { category: 'managed_hosting__server_infrastructure_incident' },
  storage: { category: 'managed_hosting__storage_incident' },
  backup: { category: 'backup_recovery__backup_incident' },
  virtualization: { category: 'managed_hosting__virtualization_incident' },
  connectivity: { category: 'network__internet_isp_incident' },
  hardware: { category: 'managed_hosting__server_infrastructure_incident' },
  performance: { category: 'managed_hosting__server_infrastructure_incident' },
  availability: { category: 'managed_hosting__server_infrastructure_incident' },
  cloud: { category: 'azure_cloud__azure_platform_incident' },
  // SOC
  security_incident: { category: 'security_soc__security_incident_response' },
  malware: { category: 'security_soc__endpoint_security_incident' },
  phishing: { category: 'security_soc__email_security_incident' },
  authentication: { category: 'security_soc__identity_access_security_incident' },
  firewall: { category: 'network__firewall_incident' },
  endpoint_security: { category: 'security_soc__endpoint_security_incident' },
  vulnerability: { category: 'vulnerability_management__vulnerability_management_incident' },
  suspicious_activity: { category: 'security_soc__security_monitoring_incident' },
  policy_violation: { category: 'security_soc__endpoint_security_incident' },
  // AMC (kept, mapped to themselves)
  preventive_maintenance: { category: 'preventive_maintenance' },
  breakdown_support: { category: 'breakdown_support' },
  site_visit: { category: 'site_visit' },
  hardware_support: { category: 'hardware_support' },
  network_support: { category: 'network_support' },
  server_support: { category: 'server_support' },
  inspection: { category: 'inspection' },
  health_check: { category: 'health_check' },
  // Service desk
  access: { category: 'end_user_computing__user_authentication_incident' },
  software: { category: 'end_user_computing__software_application_incident' },
  email_collab: { category: 'microsoft_365__exchange_online_incident' },
  end_user_device: { category: 'end_user_computing__desktop_laptop_incident' },
  other: { category: 'end_user_computing__workspace_user_experience_incident' },
};

export const LEGACY_SUBCATEGORY_MAP: Record<string, LegacySubcategoryTarget> = {
  // network
  switch: { category: 'network__switch_incident', subcategory: 'inc_0124' },
  router: { category: 'network__wan_incident', subcategory: 'inc_0141' },
  wan_link: { category: 'network__internet_isp_incident', subcategory: 'inc_0101' },
  wifi: { category: 'network__wireless_incident', subcategory: 'inc_0132' },
  vpn: { category: 'network__vpn_incident', subcategory: 'inc_0092' },
  lan: { category: 'network__lan_incident', subcategory: 'inc_0133' },
  // server
  os: { category: 'managed_hosting__server_infrastructure_incident', subcategory: 'inc_0165' },
  server_hardware: { category: 'managed_hosting__server_infrastructure_incident', subcategory: 'inc_0176' },
  patching: { category: 'managed_hosting__server_infrastructure_incident', subcategory: 'inc_0164' },
  server_performance: { category: 'managed_hosting__server_infrastructure_incident', subcategory: 'inc_0169' },
  service_down: { category: 'managed_hosting__server_infrastructure_incident', subcategory: 'inc_0163' },
  // storage
  capacity: { category: 'managed_hosting__storage_incident', subcategory: 'inc_0196' },
  disk_failure: { category: 'managed_hosting__storage_incident', subcategory: 'inc_0194' },
  san: { category: 'managed_hosting__storage_incident', subcategory: 'inc_0199' },
  // backup
  job_failure: { category: 'backup_recovery__backup_incident', subcategory: 'inc_0256' },
  restore: { category: 'backup_recovery__restore_incident', subcategory: 'inc_0270' },
  backup_policy: { category: 'backup_recovery__backup_incident', subcategory: 'inc_0267' },
  // virtualization
  vm: { category: 'managed_hosting__virtualization_incident', subcategory: 'inc_0178' },
  hypervisor: { category: 'managed_hosting__virtualization_incident', subcategory: 'inc_0177' },
  cluster: { category: 'managed_hosting__virtualization_incident', subcategory: 'inc_0185' },
  // connectivity
  internet: { category: 'network__internet_isp_incident', subcategory: 'inc_0093' },
  site_to_site: { category: 'network__vpn_incident', subcategory: 'inc_0087' },
  // hardware
  power: { category: 'dc_colocation__power_electrical_incident', subcategory: 'inc_0597' },
  component_failure: { category: 'managed_hosting__server_infrastructure_incident', subcategory: 'inc_0176' },
  // security
  data_breach: { category: 'security_soc__security_incident_response', subcategory: 'inc_0393' },
  unauthorized_access: { category: 'security_soc__security_incident_response', subcategory: 'inc_0395' },
  ransomware: { category: 'security_soc__endpoint_security_incident', subcategory: 'inc_0379' },
  trojan: { category: 'security_soc__endpoint_security_incident', subcategory: 'inc_0378' },
  credential_phishing: { category: 'security_soc__email_security_incident', subcategory: 'inc_0368' },
  brute_force: { category: 'security_soc__identity_access_security_incident', subcategory: 'inc_0362' },
  mfa_bypass: { category: 'security_soc__identity_access_security_incident', subcategory: 'inc_0364' },
  rule_change: { category: 'network__firewall_incident', subcategory: 'inc_0074' },
  ips_alert: { category: 'network__firewall_incident', subcategory: 'inc_0079' },
  critical_cve: { category: 'vulnerability_management__vulnerability_management_incident', subcategory: 'inc_0344' },
  // AMC (kept, mapped to themselves)
  scheduled_pm: { category: 'preventive_maintenance', subcategory: 'scheduled_pm' },
  emergency_visit: { category: 'breakdown_support', subcategory: 'emergency_visit' },
  part_replacement: { category: 'hardware_support', subcategory: 'part_replacement' },
  // service desk
  new_user: { category: 'end_user_computing__user_authentication_incident', subcategory: 'inc_0719' },
  password_reset: { category: 'end_user_computing__user_authentication_incident', subcategory: 'inc_0715' },
  permission_change: { category: 'end_user_computing__user_authentication_incident', subcategory: 'inc_0719' },
  installation: { category: 'end_user_computing__software_application_incident', subcategory: 'inc_0732' },
  license: { category: 'end_user_computing__software_application_incident', subcategory: 'inc_0734' },
};

export const LEGACY_CATEGORY_KEYS = Object.keys(LEGACY_CATEGORY_MAP);
export const LEGACY_SUBCATEGORY_KEYS = Object.keys(LEGACY_SUBCATEGORY_MAP);
