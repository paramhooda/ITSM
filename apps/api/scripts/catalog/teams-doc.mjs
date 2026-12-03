/**
 * The thirteen teams, the 25 → 13 assignment-group map and the 38 routing rules
 * of the teams commit as docs/CATALOG-DEFAULTS.md prints them: a documentation
 * mirror of apps/api/src/seed/options.ts (TEAM_SEEDS) and
 * apps/api/src/seed/catalog/routing.ts (ASSIGNMENT_RULE_SPECS, TEAMS_MAP),
 * rendered by write-report.mjs. The mirror is pinned to the code by
 * apps/api/test/teams-defaults.test.ts ("the documentation tables match the
 * seeds"), which imports this module and compares every key, name, type,
 * mailbox, description, rule name, team, ticket type and scope count, so a
 * change to the seeds fails the test until this file (and the regenerated
 * document) follow.
 */
/** [key, name, teamType, mailbox, description (what routes there)]. */
export const TEAM_DEFAULTS = [
  ['service_desk', 'Service Desk', 'service_desk', 'servicedesk@msp.local', 'First line for customers: End User Computing incidents and the workplace requests, ITSM Administration requests and changes, the commercial-first change activities (licences, links, onboarding, subscriptions) and every incident or request no rule, service or contract routes elsewhere.'],
  ['noc', 'Network Operations Center', 'noc', 'noc@msp.local', 'Monitoring, event management and 24x7 first response: Monitoring & Tooling incidents, monitoring requests and changes, and the tickets the monitoring integration raises. Network and server work is owned by the Network and Server & Virtualization teams.'],
  ['network', 'Network Team', 'network', 'network@msp.local', 'LAN, WAN, wireless, routing and load balancing: Network incidents other than firewall and VPN, the Network Operations, Wireless Network and Network / ADC requests, and Network changes other than firewall and IDS & DDoS.'],
  ['network_security', 'Network Security & Firewall Team', 'network', 'network-security@msp.local', 'Perimeter security on the network: Firewall and VPN incidents, Firewall and IDS & DDoS requests and changes. Typed as a network team so it sits with the other network engineers on the NOC dashboard.'],
  ['soc', 'Security Operations Center', 'soc', 'soc@msp.local', 'Security monitoring and response: Security SOC and Vulnerability Management incidents, the SOC, Endpoint Security and Vulnerability Management requests and changes, and the tickets the SIEM integration raises.'],
  ['infra', 'Server & Virtualization Team', 'infrastructure', 'infra@msp.local', 'Servers, hypervisors, identity and core infrastructure services: Managed Hosting incidents other than storage, the Server Infrastructure, Identity / Active Directory, Infrastructure Services and Virtualization requests, and Server and Virtualization changes.'],
  ['storage', 'Storage, Backup & DR Team', 'infrastructure', 'storage@msp.local', 'Storage arrays, backup platforms and disaster recovery: Managed Hosting storage incidents, Backup & Recovery and Disaster Recovery incidents, and the Storage, Backup and Disaster Recovery requests and changes.'],
  ['database', 'Database Team', 'infrastructure', 'database@msp.local', 'Database administration: Database incidents, requests and changes.'],
  ['cloud', 'Cloud Services Team', 'cloud', 'cloud@msp.local', 'Public cloud platforms: Azure Cloud and AWS Cloud incidents, the Cloud Services requests and Public Cloud changes. Distributor portal, licensing and account operations requests go to the Service Desk as the commercial intake.'],
  ['m365', 'Microsoft 365 & Collaboration Team', 'cloud', 'm365@msp.local', 'Microsoft 365 and collaboration workloads: Microsoft 365 incidents, requests and changes.'],
  ['sap', 'SAP Basis Team', 'infrastructure', 'sap@msp.local', 'SAP Basis administration: SAP Basis requests and changes (the incident master has no SAP area; add catalogs under a root to route incidents here).'],
  ['mft', 'Managed File Transfer Team', 'infrastructure', 'mft@msp.local', 'Managed file transfer platforms: Managed File Transfer incidents and the MFT Services requests and changes.'],
  ['field', 'DC Facilities & Field Services', 'field', 'field@msp.local', 'Data centre facilities, power and hardware, and on-site engineering: DC & Colocation incidents, the DC Facilities, Power & Electrical and Hardware requests and changes, the AMC & Field Service root and preventive-maintenance visits.'],
];
/** The request master's assignment groups folded onto the teams: [group, team key]; commit 4 writes the team onto each catalog item. */
export const ASSIGNMENT_GROUPS = [
  ['Microsoft 365 Team', 'm365'],
  ['Network Operations Team', 'network'],
  ['Wireless Network Team', 'network'],
  ['Network / ADC Team', 'network'],
  ['Network Security / Firewall Team', 'network_security'],
  ['Network Security Team', 'network_security'],
  ['SOC Team', 'soc'],
  ['Endpoint Security Team', 'soc'],
  ['Vulnerability Management Team', 'soc'],
  ['Datacenter Facilities Team', 'field'],
  ['Datacenter Hardware Team', 'field'],
  ['Cloud Services Team', 'cloud'],
  ['Cloud Licensing / Account Operations Team', 'service_desk'],
  ['SAP Basis Team', 'sap'],
  ['Server Infrastructure Team', 'infra'],
  ['Identity / Active Directory Team', 'infra'],
  ['Infrastructure Services Team', 'infra'],
  ['Virtualization Team', 'infra'],
  ['Backup Operations Team', 'storage'],
  ['Storage Team', 'storage'],
  ['Disaster Recovery Team', 'storage'],
  ['MFT Services Team', 'mft'],
  ['ITSM Administration Team', 'service_desk'],
  ['Database Team', 'database'],
  ['Monitoring / NOC Team', 'noc'],
];
/** The routing rules in seed order: [name, team key, ticket types, categories in the condition, leaves in the condition]. */
export const ASSIGNMENT_RULES = [
  ['Incidents · End User Computing', 'service_desk', 'incident, problem', 8, 0],
  ['Incidents · Monitoring & Tooling', 'noc', 'incident, problem', 5, 0],
  ['Incidents · Network › Firewall, VPN', 'network_security', 'incident, problem', 2, 0],
  ['Incidents · Network', 'network', 'incident, problem', 11, 0],
  ['Incidents · Security SOC', 'soc', 'incident, problem', 6, 0],
  ['Incidents · Vulnerability Management', 'soc', 'incident, problem', 1, 0],
  ['Incidents · Managed Hosting › Storage', 'storage', 'incident, problem', 1, 0],
  ['Incidents · Managed Hosting', 'infra', 'incident, problem', 9, 0],
  ['Incidents · Backup & Recovery', 'storage', 'incident, problem', 4, 0],
  ['Incidents · Disaster Recovery', 'storage', 'incident, problem', 1, 0],
  ['Incidents · Database', 'database', 'incident, problem', 1, 0],
  ['Incidents · Azure Cloud', 'cloud', 'incident, problem', 8, 0],
  ['Incidents · AWS Cloud', 'cloud', 'incident, problem', 8, 0],
  ['Incidents · Microsoft 365', 'm365', 'incident, problem', 5, 0],
  ['Incidents · Managed File Transfer', 'mft', 'incident, problem', 7, 0],
  ['Incidents · DC & Colocation', 'field', 'incident, problem', 6, 0],
  ['Incidents · AMC & Field Service', 'field', 'incident, problem', 8, 0],
  ['Changes · Commercial-first activities', 'service_desk', 'change', 0, 28],
  ['Changes · Network › Firewall, IDS & DDoS', 'network_security', 'change', 2, 0],
  ['Changes · Network', 'network', 'change', 9, 0],
  ['Changes · Monitoring & Tooling', 'noc', 'change', 3, 0],
  ['Changes · Server', 'infra', 'change', 7, 0],
  ['Changes · Virtualization', 'infra', 'change', 5, 0],
  ['Changes · Storage', 'storage', 'change', 8, 0],
  ['Changes · Backup & Recovery', 'storage', 'change', 6, 0],
  ['Changes · Disaster Recovery', 'storage', 'change', 4, 0],
  ['Changes · Database', 'database', 'change', 6, 0],
  ['Changes · Hardware', 'field', 'change', 7, 0],
  ['Changes · Power & Electrical', 'field', 'change', 6, 0],
  ['Changes · DC Facilities', 'field', 'change', 4, 0],
  ['Changes · Public Cloud', 'cloud', 'change', 3, 0],
  ['Changes · Microsoft 365', 'm365', 'change', 3, 0],
  ['Changes · Managed File Transfer', 'mft', 'change', 3, 0],
  ['Changes · Security SOC', 'soc', 'change', 5, 0],
  ['Changes · Endpoint Security', 'soc', 'change', 4, 0],
  ['Changes · Vulnerability Management', 'soc', 'change', 2, 0],
  ['Changes · ITSM Administration', 'service_desk', 'change', 4, 0],
  ['Changes · SAP Basis', 'sap', 'change', 11, 0],
];
