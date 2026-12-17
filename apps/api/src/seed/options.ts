/**
 * Default configurable option lists. Keys are stable identifiers referenced by
 * code (e.g. status category logic) while labels/colours are editable by
 * administrators. Everything here can be modified or extended in the UI.
 */
export interface OptionSeed {
  key: string;
  label: string;
  description?: string;
  domain?: 'general' | 'noc' | 'soc' | 'amc' | 'service_desk';
  statusCategory?: 'new' | 'open' | 'pending' | 'resolved' | 'closed' | 'cancelled';
  pausesSla?: boolean;
  level?: number;
  color?: string;
  icon?: string;
  appliesTo?: string[];
  /** Key of the parent option (its type comes from OPTION_PARENT_TYPES, e.g. ticket_subcategory -> ticket_category). */
  parent?: string;
  isDefault?: boolean;
  metadata?: Record<string, unknown>;
}

export const OPTION_SEEDS: Record<string, OptionSeed[]> = {
  ticket_status: [
    { key: 'new', label: 'New', statusCategory: 'new', color: 'blue', isDefault: true },
    { key: 'in_progress', label: 'In Progress', statusCategory: 'open', color: 'indigo' },
    { key: 'pending_customer', label: 'Pending Customer', statusCategory: 'pending', pausesSla: true, color: 'amber' },
    { key: 'pending_vendor', label: 'Pending Vendor', statusCategory: 'pending', pausesSla: true, color: 'amber' },
    { key: 'pending_change', label: 'Pending Change', statusCategory: 'pending', pausesSla: true, color: 'amber', appliesTo: ['incident', 'problem'] },
    { key: 'on_hold', label: 'On Hold', statusCategory: 'pending', pausesSla: true, color: 'slate' },
    { key: 'resolved', label: 'Resolved', statusCategory: 'resolved', color: 'green' },
    { key: 'closed', label: 'Closed', statusCategory: 'closed', color: 'gray' },
    { key: 'cancelled', label: 'Cancelled', statusCategory: 'cancelled', color: 'gray' },
    // Service requests
    // Every type: an approval is a lifecycle step on incidents and problems too (the party decides whether the clocks pause).
    { key: 'awaiting_approval', label: 'Awaiting Approval', statusCategory: 'pending', pausesSla: true, color: 'purple' },
    { key: 'in_fulfilment', label: 'In Fulfilment', statusCategory: 'open', color: 'indigo', appliesTo: ['request'] },
    { key: 'fulfilled', label: 'Fulfilled', statusCategory: 'resolved', color: 'green', appliesTo: ['request'] },
    { key: 'rejected', label: 'Rejected', statusCategory: 'cancelled', color: 'red', appliesTo: ['request', 'change'] },
    // Problems
    { key: 'under_investigation', label: 'Under Investigation', statusCategory: 'open', color: 'indigo', appliesTo: ['problem'] },
    { key: 'root_cause_identified', label: 'Root Cause Identified', statusCategory: 'open', color: 'teal', appliesTo: ['problem'] },
    { key: 'known_error', label: 'Known Error', statusCategory: 'open', color: 'orange', appliesTo: ['problem'] },
    // Changes
    { key: 'draft', label: 'Draft', statusCategory: 'new', color: 'slate', appliesTo: ['change'] },
    { key: 'approved', label: 'Approved', statusCategory: 'open', color: 'teal', appliesTo: ['change'] },
    { key: 'scheduled', label: 'Scheduled', statusCategory: 'open', color: 'cyan', appliesTo: ['change'] },
    { key: 'implementing', label: 'Implementing', statusCategory: 'open', color: 'indigo', appliesTo: ['change'] },
    // A stage of the change's own work, not a wait on anyone: no reason, no pending block, no pause (`metadata.wait`).
    { key: 'review', label: 'Post-Implementation Review', statusCategory: 'pending', color: 'purple', appliesTo: ['change'], metadata: { wait: false } },
    { key: 'implemented', label: 'Implemented', statusCategory: 'resolved', color: 'green', appliesTo: ['change'] },
    { key: 'failed', label: 'Failed / Backed Out', statusCategory: 'resolved', color: 'red', appliesTo: ['change'] },
  ],
  ticket_priority: [
    { key: 'p1', label: 'P1 - Critical', level: 1, color: 'red', description: 'Complete outage of a critical service; business stopped.' },
    { key: 'p2', label: 'P2 - High', level: 2, color: 'orange', description: 'Major degradation; significant business impact.' },
    { key: 'p3', label: 'P3 - Medium', level: 3, color: 'amber', isDefault: true, description: 'Limited impact; workaround available.' },
    { key: 'p4', label: 'P4 - Low', level: 4, color: 'blue', description: 'Minor issue; no business impact.' },
    { key: 'p5', label: 'P5 - Planning', level: 5, color: 'slate', description: 'Scheduled / planned work.' },
  ],
  ticket_impact: [
    { key: 'high', label: 'High - Organization/site wide', level: 1 },
    { key: 'medium', label: 'Medium - Department/multiple users', level: 2, isDefault: true },
    { key: 'low', label: 'Low - Single user', level: 3 },
  ],
  ticket_urgency: [
    { key: 'high', label: 'High - Immediate', level: 1 },
    { key: 'medium', label: 'Medium - Soon', level: 2, isDefault: true },
    { key: 'low', label: 'Low - Can wait', level: 3 },
  ],
  ticket_source: [
    { key: 'portal', label: 'Customer Portal', isDefault: true },
    { key: 'email', label: 'Email' },
    { key: 'phone', label: 'Phone' },
    { key: 'monitoring', label: 'Monitoring (PRTG)' },
    { key: 'siem', label: 'SIEM (FortiSIEM)' },
    { key: 'engineer', label: 'Engineer' },
    { key: 'field', label: 'Field Visit' },
    { key: 'ai', label: 'AI Assistant' },
    { key: 'api', label: 'API / Integration' },
  ],
  // The classification trees (roots -> categories -> leaves) load from the catalog masters in `seed/catalog/` before this
  // list runs; only the platform-added rows live here. The 24 legacy ticket_category and 39 ticket_subcategory seeds were
  // removed: their keys live on in `packages/shared/src/legacy.ts` (LEGACY_CATEGORY_MAP, LEGACY_SUBCATEGORY_MAP) so an
  // upgraded installation can deactivate or gather them, and a fresh database never holds them.
  ticket_service_area: [
    // Platform root for the AMC categories the field module raises preventive-maintenance requests under (pm.ticket_category_key).
    { key: 'amc_field', label: 'AMC & Field Service', description: 'Annual maintenance, preventive maintenance and on-site engineering work.', domain: 'amc', icon: 'wrench', appliesTo: ['incident', 'request'], metadata: { source: 'platform', sourceNames: [] } },
  ],
  ticket_category: [
    // AMC (kept under the platform root; the field module and the AMC dashboard use them)
    { key: 'preventive_maintenance', label: 'Preventive Maintenance', domain: 'amc', icon: 'wrench', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'breakdown_support', label: 'Breakdown Support', domain: 'amc', icon: 'alert-triangle', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'site_visit', label: 'Site Visit', domain: 'amc', icon: 'map-pin', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'hardware_support', label: 'Hardware Support', domain: 'amc', icon: 'hard-drive', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'network_support', label: 'Network Support', domain: 'amc', icon: 'network', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'server_support', label: 'Server Support', domain: 'amc', icon: 'server', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'inspection', label: 'Inspection', domain: 'amc', icon: 'clipboard-check', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    { key: 'health_check', label: 'Health Check', domain: 'amc', icon: 'stethoscope', parent: 'amc_field', appliesTo: ['incident', 'request'] },
    // The nine platform workplace requests (the masters carry no End User Computing request catalog, Q22) group under this
    // sub of the incident root End User Computing, which the tree data file defines (seeded before this list).
    { key: 'end_user_computing__workplace', label: 'Workplace', description: 'Workplace requests a service desk raises most: access, new users, software, devices, restores, certificates, reports and maintenance.', domain: 'service_desk', icon: 'headset', parent: 'end_user_computing', appliesTo: ['request'], metadata: { source: 'platform', sourceLevel: 'sub' } },
  ],
  ticket_subcategory: [
    // AMC leaves, kept so the AMC root is not the only root with an empty third column.
    { key: 'scheduled_pm', label: 'Scheduled PM', parent: 'preventive_maintenance', domain: 'amc', appliesTo: ['incident', 'request'] },
    { key: 'emergency_visit', label: 'Emergency Visit', parent: 'breakdown_support', domain: 'amc', appliesTo: ['incident', 'request'] },
    { key: 'part_replacement', label: 'Part Replacement', parent: 'hardware_support', domain: 'amc', appliesTo: ['incident', 'request'] },
  ],
  resolution_code: [
    { key: 'fixed', label: 'Fixed', isDefault: true },
    { key: 'workaround', label: 'Workaround Provided' },
    { key: 'config_change', label: 'Configuration Change' },
    { key: 'hardware_replaced', label: 'Hardware Replaced' },
    { key: 'vendor_fixed', label: 'Resolved by Vendor' },
    { key: 'user_error', label: 'User Error / Guidance' },
    { key: 'no_fault_found', label: 'No Fault Found' },
    { key: 'cannot_reproduce', label: 'Cannot Reproduce' },
    { key: 'duplicate', label: 'Duplicate' },
    { key: 'out_of_scope_advised', label: 'Out of Scope - Customer Advised' },
    { key: 'self_recovered', label: 'Self Recovered' },
  ],
  closure_code: [
    { key: 'resolved_confirmed', label: 'Resolved - Customer Confirmed', isDefault: true },
    { key: 'resolved_auto', label: 'Resolved - Auto Closed' },
    { key: 'cancelled_by_customer', label: 'Cancelled by Customer' },
    { key: 'duplicate', label: 'Duplicate' },
    { key: 'no_response', label: 'No Customer Response' },
    { key: 'rejected', label: 'Rejected' },
  ],
  customer_type: [
    { key: 'enterprise', label: 'Enterprise' },
    { key: 'mid_market', label: 'Mid-Market', isDefault: true },
    { key: 'smb', label: 'SMB' },
    { key: 'government', label: 'Government / PSU' },
    { key: 'strategic', label: 'Strategic Account' },
  ],
  customer_status: [
    { key: 'active', label: 'Active', color: 'green', isDefault: true },
    { key: 'onboarding', label: 'Onboarding', color: 'blue' },
    { key: 'prospect', label: 'Prospect', color: 'gray' },
    { key: 'suspended', label: 'Suspended', color: 'amber' },
    { key: 'churned', label: 'Churned', color: 'gray' },
  ],
  customer_industry: [
    { key: 'manufacturing', label: 'Manufacturing' },
    { key: 'bfsi', label: 'Banking & Financial Services' },
    { key: 'healthcare', label: 'Healthcare' },
    { key: 'pharma', label: 'Pharmaceuticals' },
    { key: 'retail', label: 'Retail' },
    { key: 'it_services', label: 'IT / ITES' },
    { key: 'education', label: 'Education' },
    { key: 'government', label: 'Government' },
    { key: 'logistics', label: 'Logistics' },
    { key: 'energy', label: 'Energy & Utilities' },
    { key: 'other', label: 'Other' },
  ],
  site_type: [
    { key: 'corporate_hq', label: 'Corporate Office' },
    { key: 'plant', label: 'Plant / Factory' },
    { key: 'office', label: 'Office', isDefault: true },
    { key: 'data_center', label: 'Data Center' },
    { key: 'branch', label: 'Branch' },
    { key: 'warehouse', label: 'Warehouse' },
    { key: 'cloud', label: 'Cloud Region' },
  ],
  contract_type: [
    { key: 'amc', label: 'AMC' },
    { key: 'managed_services', label: 'Managed Services', isDefault: true },
    { key: 'noc', label: 'NOC Services' },
    { key: 'soc', label: 'SOC Services' },
    { key: 'infrastructure_support', label: 'Infrastructure Support' },
    { key: 'network_support', label: 'Network Support' },
    { key: 'security_services', label: 'Security Services' },
    { key: 'cloud_support', label: 'Cloud Support' },
    { key: 'project', label: 'Project' },
    { key: 'other', label: 'Other' },
  ],
  contract_status: [
    { key: 'draft', label: 'Draft', color: 'slate' },
    { key: 'active', label: 'Active', color: 'green' },
    { key: 'expiring', label: 'Expiring Soon', color: 'amber' },
    { key: 'expired', label: 'Expired', color: 'red' },
    { key: 'renewed', label: 'Renewed', color: 'blue' },
    { key: 'terminated', label: 'Terminated', color: 'gray' },
  ],
  entitlement_type: [
    { key: 'site_visits', label: 'Site Visits', metadata: { unit: 'visits' } },
    { key: 'pm_visits', label: 'Preventive Maintenance Visits', metadata: { unit: 'visits' } },
    { key: 'engineering_hours', label: 'Engineering Hours', metadata: { unit: 'hours' } },
    { key: 'remote_support_hours', label: 'Remote Support Hours', metadata: { unit: 'hours' } },
    { key: 'onsite_support_hours', label: 'On-site Support Hours', metadata: { unit: 'hours' } },
    { key: 'incidents', label: 'Incidents', metadata: { unit: 'incidents' } },
    { key: 'hardware_replacements', label: 'Hardware Replacements', metadata: { unit: 'count' } },
    { key: 'other', label: 'Other', metadata: { unit: 'count' } },
  ],
  scope_header: [
    { key: 'sites', label: 'Sites & Locations' },
    { key: 'device_types', label: 'Device Types' },
    { key: 'services', label: 'Services' },
    { key: 'activities', label: 'Activities' },
    { key: 'applications', label: 'Applications' },
    { key: 'users', label: 'Users & Endpoints' },
  ],
  scope_category: [
    { key: 'infrastructure', label: 'Infrastructure' },
    { key: 'network', label: 'Network' },
    { key: 'security', label: 'Security' },
    { key: 'applications', label: 'Applications' },
    { key: 'end_user', label: 'End User' },
    { key: 'cloud', label: 'Cloud' },
    { key: 'backup', label: 'Backup & DR' },
  ],
  scope_type: [
    { key: 'included', label: 'Included', isDefault: true },
    { key: 'excluded', label: 'Excluded' },
    { key: 'optional_billable', label: 'Optional (Billable)' },
  ],
  scope_status: [
    { key: 'active', label: 'Active', isDefault: true },
    { key: 'pending_review', label: 'Pending Review' },
    { key: 'retired', label: 'Retired' },
  ],
  // Service catalog taxonomy (two levels): MSP practice areas and the service lines within them.
  service_category: [
    { key: 'managed_infrastructure', label: 'Managed Infrastructure (NOC)', description: 'Monitoring and management of network, server, storage, cloud and end-user infrastructure.', domain: 'noc', icon: 'server', color: 'blue' },
    { key: 'managed_security', label: 'Managed Security (SOC)', description: 'Security monitoring, endpoint, perimeter and vulnerability management delivered by the SOC.', domain: 'soc', icon: 'shield-check', color: 'red' },
    { key: 'amc_field', label: 'AMC & Field Services', description: 'Annual maintenance contracts, preventive maintenance and on-site engineering.', domain: 'amc', icon: 'wrench', color: 'amber' },
    { key: 'service_desk', label: 'Service Desk & End User', description: 'Service desk, IT service requests and access management for end users.', domain: 'service_desk', icon: 'headset', color: 'teal' },
    { key: 'professional_services', label: 'Professional Services', description: 'Projects, implementations, consulting and audits.', domain: 'general', icon: 'briefcase', color: 'violet' },
  ],
  service_subcategory: [
    { key: 'network_management', label: 'Network Management', parent: 'managed_infrastructure', domain: 'noc' },
    { key: 'server_virtualization', label: 'Server & Virtualization', parent: 'managed_infrastructure', domain: 'noc' },
    { key: 'storage_backup', label: 'Storage & Backup', parent: 'managed_infrastructure', domain: 'noc' },
    { key: 'cloud_management', label: 'Cloud Management', parent: 'managed_infrastructure', domain: 'noc' },
    { key: 'end_user_computing', label: 'End-user Computing', parent: 'managed_infrastructure', domain: 'noc' },
    { key: 'security_monitoring', label: 'Security Monitoring & SIEM', parent: 'managed_security', domain: 'soc' },
    { key: 'endpoint_security', label: 'Endpoint Security', parent: 'managed_security', domain: 'soc' },
    { key: 'perimeter_security', label: 'Perimeter & Firewall Management', parent: 'managed_security', domain: 'soc' },
    { key: 'vulnerability_management', label: 'Vulnerability Management', parent: 'managed_security', domain: 'soc' },
    { key: 'hardware_amc', label: 'Hardware AMC', parent: 'amc_field', domain: 'amc' },
    { key: 'preventive_maintenance', label: 'Preventive Maintenance', parent: 'amc_field', domain: 'amc' },
    { key: 'onsite_support', label: 'On-site Support', parent: 'amc_field', domain: 'amc' },
    { key: 'service_desk_support', label: 'Service Desk', parent: 'service_desk', domain: 'service_desk' },
    { key: 'service_requests', label: 'IT Service Requests', parent: 'service_desk', domain: 'service_desk' },
    { key: 'access_management', label: 'Access Management', parent: 'service_desk', domain: 'service_desk' },
    { key: 'projects_implementation', label: 'Projects & Implementation', parent: 'professional_services' },
    { key: 'consulting_audits', label: 'Consulting & Audits', parent: 'professional_services' },
  ],
  service_status: [
    { key: 'active', label: 'Active', isDefault: true, color: 'green' },
    { key: 'in_development', label: 'In Development', color: 'blue' },
    { key: 'retired', label: 'Retired', color: 'gray' },
  ],
  asset_category: [
    { key: 'server', label: 'Server' },
    { key: 'network_switch', label: 'Network Switch' },
    { key: 'router', label: 'Router' },
    { key: 'firewall', label: 'Firewall' },
    { key: 'wireless', label: 'Wireless (AP / Controller)' },
    { key: 'storage', label: 'Storage' },
    { key: 'backup_appliance', label: 'Backup Appliance' },
    { key: 'ups', label: 'UPS / Power' },
    { key: 'endpoint', label: 'Endpoint (Laptop / Desktop)' },
    { key: 'printer', label: 'Printer' },
    { key: 'security_appliance', label: 'Security Appliance' },
    { key: 'load_balancer', label: 'Load Balancer' },
    { key: 'software_license', label: 'Software License' },
    { key: 'other', label: 'Other' },
  ],
  asset_status: [
    { key: 'in_use', label: 'In Use', isDefault: true, color: 'green' },
    { key: 'in_stock', label: 'In Stock', color: 'blue' },
    { key: 'under_repair', label: 'Under Repair', color: 'amber' },
    { key: 'retired', label: 'Retired', color: 'gray' },
    { key: 'disposed', label: 'Disposed', color: 'gray' },
    { key: 'missing', label: 'Missing', color: 'red' },
  ],
  software_category: [
    { key: 'operating_system', label: 'Operating system' },
    { key: 'productivity', label: 'Productivity & office' },
    { key: 'collaboration', label: 'Collaboration & communication' },
    { key: 'security', label: 'Security & endpoint protection' },
    { key: 'database', label: 'Database' },
    { key: 'backup', label: 'Backup & recovery' },
    { key: 'virtualisation', label: 'Virtualisation & cloud' },
    { key: 'business_application', label: 'Business application (ERP, CRM, LOB)' },
    { key: 'developer_tools', label: 'Developer tools' },
    { key: 'design', label: 'Design & engineering' },
    { key: 'utilities', label: 'Utilities' },
    { key: 'other', label: 'Other' },
  ],
  field_visit_type: [
    { key: 'breakdown', label: 'Breakdown Support' },
    { key: 'preventive_maintenance', label: 'Preventive Maintenance' },
    { key: 'installation', label: 'Installation / Deployment' },
    { key: 'inspection', label: 'Inspection' },
    { key: 'health_check', label: 'Health Check' },
    { key: 'project', label: 'Project Work' },
    { key: 'other', label: 'Other' },
  ],
  pm_frequency: [
    { key: 'weekly', label: 'Weekly' },
    { key: 'monthly', label: 'Monthly' },
    { key: 'quarterly', label: 'Quarterly', isDefault: true },
    { key: 'half_yearly', label: 'Half-Yearly' },
    { key: 'annual', label: 'Annual' },
  ],
  change_type: [
    { key: 'standard', label: 'Standard (pre-approved)' },
    { key: 'normal', label: 'Normal', isDefault: true },
    { key: 'emergency', label: 'Emergency' },
  ],
  change_risk: [
    { key: 'low', label: 'Low', level: 4, color: 'green' },
    { key: 'medium', label: 'Medium', level: 3, color: 'amber', isDefault: true },
    { key: 'high', label: 'High', level: 2, color: 'orange' },
    { key: 'very_high', label: 'Very High', level: 1, color: 'red' },
  ],
  security_severity: [
    { key: 'critical', label: 'Critical', level: 1, color: 'red' },
    { key: 'high', label: 'High', level: 2, color: 'orange' },
    { key: 'medium', label: 'Medium', level: 3, color: 'amber', isDefault: true },
    { key: 'low', label: 'Low', level: 4, color: 'blue' },
    { key: 'informational', label: 'Informational', level: 5, color: 'slate' },
  ],
  kb_type: [
    { key: 'sop', label: 'SOP' },
    { key: 'runbook', label: 'Runbook' },
    { key: 'troubleshooting', label: 'Troubleshooting Guide' },
    { key: 'faq', label: 'FAQ' },
    { key: 'known_error', label: 'Known Error' },
    { key: 'resolution', label: 'Resolution' },
    { key: 'procedure', label: 'Customer Procedure', isDefault: true },
  ],
  team_type: [
    { key: 'service_desk', label: 'Service Desk' },
    { key: 'noc', label: 'NOC' },
    { key: 'soc', label: 'SOC' },
    { key: 'field', label: 'Field Services' },
    { key: 'infrastructure', label: 'Infrastructure' },
    { key: 'network', label: 'Network' },
    { key: 'security', label: 'Security' },
    { key: 'cloud', label: 'Cloud' },
    { key: 'management', label: 'Management' },
    { key: 'general', label: 'General' },
  ],
  // The request fulfilment classes of the catalog master (F1 to F4). `metadata.hours` and `metadata.days` set the request's resolution target
  // inside the customer's policy: hours are hours; a day is a working day of the calendar the policy's request clock runs on, so on a 24x7
  // policy a business day is a calendar day (1,440 minutes) and on a 9x5 policy it is the business calendar's day (540 on the seeded one).
  // `agreedDate` only labels the clock "or agreed date". Editable on Option lists like every other type; deactivated, never deleted.
  fulfilment_class: [
    { key: 'f1', label: 'F1 · 4 business hours', description: 'Resolved within four working hours of the request clock; on a 24x7 policy, four hours.', metadata: { hours: 4 } },
    { key: 'f2', label: 'F2 · 2 business days', description: 'Resolved within two working days of the request clock; on a 24x7 policy a business day is a calendar day.', metadata: { days: 2 } },
    { key: 'f3', label: 'F3 · 5 business days', description: 'Resolved within five working days of the request clock; on a 24x7 policy a business day is a calendar day.', metadata: { days: 5 } },
    { key: 'f4', label: 'F4 · 10 business days / agreed date', description: 'Resolved within ten working days of the request clock, or by the date agreed with the customer; on a 24x7 policy a business day is a calendar day.', metadata: { days: 10, agreedDate: true } },
  ],
};

export const PRIORITY_MATRIX: [string, string, string][] = [
  ['high', 'high', 'p1'],
  ['high', 'medium', 'p2'],
  ['high', 'low', 'p3'],
  ['medium', 'high', 'p2'],
  ['medium', 'medium', 'p3'],
  ['medium', 'low', 'p4'],
  ['low', 'high', 'p3'],
  ['low', 'medium', 'p4'],
  ['low', 'low', 'p4'],
];

/**
 * The thirteen default teams of an MSP & MSSP service provider (catalog defaults
 * batch, commit 3; plan section 3.5): the operations centres, the Service Desk and
 * one team per technology domain the request master's 25 assignment groups fold
 * into (`seed/catalog/data/teams-map.json`). Inserted if missing by key, never
 * updated; `renamedFrom` lists the seed names an earlier release shipped, renamed
 * once by the stamp `team_names_v1` while the row still carries one of them. The
 * Network Security & Firewall Team is typed `network`, not `security`: its tickets
 * carry the NOC domain, so it belongs on the NOC dashboard with the other network
 * engineers (D10). Deleting a seeded team deactivates it (`iam/service.ts`).
 */
export const TEAM_SEEDS: { key: string; name: string; teamType: string; email: string; description: string; renamedFrom?: string[] }[] = [
  { key: 'service_desk', name: 'Service Desk', teamType: 'service_desk', email: 'servicedesk@msp.local', description: 'First line for customers: End User Computing incidents and the workplace requests, ITSM Administration requests and changes, the commercial-first change activities (licences, links, onboarding, subscriptions) and every incident or request no rule, service or contract routes elsewhere.' },
  { key: 'noc', name: 'Network Operations Center', teamType: 'noc', email: 'noc@msp.local', description: 'Monitoring, event management and 24x7 first response: Monitoring & Tooling incidents, monitoring requests and changes, and the tickets the monitoring integration raises. Network and server work is owned by the Network and Server & Virtualization teams.' },
  { key: 'network', name: 'Network Team', teamType: 'network', email: 'network@msp.local', description: 'LAN, WAN, wireless, routing and load balancing: Network incidents other than firewall and VPN, the Network Operations, Wireless Network and Network / ADC requests, and Network changes other than firewall and IDS & DDoS.' },
  { key: 'network_security', name: 'Network Security & Firewall Team', teamType: 'network', email: 'network-security@msp.local', description: 'Perimeter security on the network: Firewall and VPN incidents, Firewall and IDS & DDoS requests and changes. Typed as a network team so it sits with the other network engineers on the NOC dashboard.' },
  { key: 'soc', name: 'Security Operations Center', teamType: 'soc', email: 'soc@msp.local', description: 'Security monitoring and response: Security SOC and Vulnerability Management incidents, the SOC, Endpoint Security and Vulnerability Management requests and changes, and the tickets the SIEM integration raises.' },
  { key: 'infra', name: 'Server & Virtualization Team', teamType: 'infrastructure', email: 'infra@msp.local', description: 'Servers, hypervisors, identity and core infrastructure services: Managed Hosting incidents other than storage, the Server Infrastructure, Identity / Active Directory, Infrastructure Services and Virtualization requests, and Server and Virtualization changes.', renamedFrom: ['Infrastructure Team'] },
  { key: 'storage', name: 'Storage, Backup & DR Team', teamType: 'infrastructure', email: 'storage@msp.local', description: 'Storage arrays, backup platforms and disaster recovery: Managed Hosting storage incidents, Backup & Recovery and Disaster Recovery incidents, and the Storage, Backup and Disaster Recovery requests and changes.' },
  { key: 'database', name: 'Database Team', teamType: 'infrastructure', email: 'database@msp.local', description: 'Database administration: Database incidents, requests and changes.' },
  { key: 'cloud', name: 'Cloud Services Team', teamType: 'cloud', email: 'cloud@msp.local', description: 'Public cloud platforms: Azure Cloud and AWS Cloud incidents, the Cloud Services requests and Public Cloud changes. Distributor portal, licensing and account operations requests go to the Service Desk as the commercial intake.', renamedFrom: ['Cloud Team'] },
  { key: 'm365', name: 'Microsoft 365 & Collaboration Team', teamType: 'cloud', email: 'm365@msp.local', description: 'Microsoft 365 and collaboration workloads: Microsoft 365 incidents, requests and changes.' },
  { key: 'sap', name: 'SAP Basis Team', teamType: 'infrastructure', email: 'sap@msp.local', description: 'SAP Basis administration: SAP Basis requests and changes (the incident master has no SAP area; add catalogs under a root to route incidents here).' },
  { key: 'mft', name: 'Managed File Transfer Team', teamType: 'infrastructure', email: 'mft@msp.local', description: 'Managed file transfer platforms: Managed File Transfer incidents and the MFT Services requests and changes.' },
  { key: 'field', name: 'DC Facilities & Field Services', teamType: 'field', email: 'field@msp.local', description: 'Data centre facilities, power and hardware, and on-site engineering: DC & Colocation incidents, the DC Facilities, Power & Electrical and Hardware requests and changes, the AMC & Field Service root and preventive-maintenance visits.', renamedFrom: ['Field Services'] },
];

export const CI_TYPE_SEEDS = [
  { key: 'business_service', name: 'Business Service', icon: 'briefcase', color: 'purple', attributeSchema: [{ key: 'owner', label: 'Business Owner', type: 'text' }, { key: 'tier', label: 'Service Tier', type: 'select', options: ['tier1', 'tier2', 'tier3'] }] },
  { key: 'application', name: 'Application', icon: 'app-window', color: 'violet', attributeSchema: [{ key: 'vendor', label: 'Vendor', type: 'text' }, { key: 'version', label: 'Version', type: 'text' }, { key: 'url', label: 'URL', type: 'text' }] },
  { key: 'database', name: 'Database', icon: 'database', color: 'teal', attributeSchema: [{ key: 'engine', label: 'Engine', type: 'text' }, { key: 'version', label: 'Version', type: 'text' }, { key: 'port', label: 'Port', type: 'number' }] },
  { key: 'server', name: 'Physical Server', icon: 'server', color: 'blue', attributeSchema: [{ key: 'cpu', label: 'CPU', type: 'text' }, { key: 'memoryGb', label: 'Memory (GB)', type: 'number' }, { key: 'rack', label: 'Rack / Position', type: 'text' }, { key: 'iloIp', label: 'Management IP', type: 'text' }] },
  { key: 'virtual_machine', name: 'Virtual Machine', icon: 'box', color: 'sky', attributeSchema: [{ key: 'vcpu', label: 'vCPU', type: 'number' }, { key: 'memoryGb', label: 'Memory (GB)', type: 'number' }, { key: 'diskGb', label: 'Disk (GB)', type: 'number' }] },
  { key: 'hypervisor', name: 'Hypervisor', icon: 'layers', color: 'indigo', attributeSchema: [{ key: 'platform', label: 'Platform', type: 'select', options: ['vmware', 'hyperv', 'proxmox', 'kvm', 'nutanix'] }, { key: 'cluster', label: 'Cluster', type: 'text' }] },
  { key: 'network_switch', name: 'Network Switch', icon: 'network', color: 'green', attributeSchema: [{ key: 'ports', label: 'Port Count', type: 'number' }, { key: 'stackMember', label: 'Stack Member', type: 'text' }, { key: 'managementVlan', label: 'Management VLAN', type: 'text' }] },
  { key: 'router', name: 'Router', icon: 'route', color: 'emerald', attributeSchema: [{ key: 'wanProvider', label: 'WAN Provider', type: 'text' }, { key: 'circuitId', label: 'Circuit ID', type: 'text' }, { key: 'bandwidth', label: 'Bandwidth', type: 'text' }] },
  { key: 'firewall', name: 'Firewall', icon: 'shield', color: 'red', attributeSchema: [{ key: 'haMode', label: 'HA Mode', type: 'select', options: ['standalone', 'active_passive', 'active_active'] }, { key: 'licenseExpiry', label: 'License Expiry', type: 'date' }] },
  { key: 'wireless_controller', name: 'Wireless Controller', icon: 'radio', color: 'lime' },
  { key: 'access_point', name: 'Access Point', icon: 'wifi', color: 'lime' },
  { key: 'load_balancer', name: 'Load Balancer', icon: 'scale', color: 'cyan' },
  { key: 'storage_array', name: 'Storage Array', icon: 'hard-drive', color: 'amber', attributeSchema: [{ key: 'capacityTb', label: 'Capacity (TB)', type: 'number' }, { key: 'protocol', label: 'Protocol', type: 'text' }] },
  { key: 'nas', name: 'NAS', icon: 'hard-drive', color: 'amber' },
  { key: 'san_switch', name: 'SAN Switch', icon: 'git-branch', color: 'amber' },
  { key: 'backup_system', name: 'Backup System', icon: 'archive', color: 'orange', attributeSchema: [{ key: 'software', label: 'Backup Software', type: 'text' }, { key: 'retentionDays', label: 'Retention (days)', type: 'number' }] },
  { key: 'security_appliance', name: 'Security Appliance', icon: 'shield-check', color: 'rose' },
  { key: 'cloud_account', name: 'Cloud Account / Subscription', icon: 'cloud', color: 'sky', attributeSchema: [{ key: 'provider', label: 'Provider', type: 'select', options: ['aws', 'azure', 'gcp', 'oci', 'other'] }, { key: 'accountId', label: 'Account ID', type: 'text' }] },
  { key: 'cloud_resource', name: 'Cloud Resource', icon: 'cloud-cog', color: 'sky', attributeSchema: [{ key: 'resourceType', label: 'Resource Type', type: 'text' }, { key: 'region', label: 'Region', type: 'text' }] },
  { key: 'ups', name: 'UPS', icon: 'battery-charging', color: 'yellow', attributeSchema: [{ key: 'capacityKva', label: 'Capacity (kVA)', type: 'number' }, { key: 'batteryReplacedOn', label: 'Battery Replaced On', type: 'date' }] },
  { key: 'endpoint', name: 'Endpoint', icon: 'laptop', color: 'slate' },
  { key: 'printer', name: 'Printer', icon: 'printer', color: 'slate' },
  { key: 'ip_phone', name: 'IP Phone / Voice', icon: 'phone', color: 'slate' },
  { key: 'iot_device', name: 'IoT / OT Device', icon: 'cpu', color: 'slate' },
  { key: 'other', name: 'Other', icon: 'box', color: 'gray' },
];

/**
 * impactDirection: 'downstream' = the SOURCE is impacted when the TARGET fails,
 * 'upstream' = the TARGET is impacted when the SOURCE fails, 'none' = no propagation.
 */
export const RELATIONSHIP_TYPE_SEEDS = [
  { key: 'depends_on', name: 'Depends on', inverseName: 'Is dependency of', impactDirection: 'downstream' },
  { key: 'runs_on', name: 'Runs on', inverseName: 'Runs', impactDirection: 'downstream' },
  { key: 'hosted_on', name: 'Hosted on', inverseName: 'Hosts', impactDirection: 'downstream' },
  { key: 'connected_to', name: 'Connected to', inverseName: 'Connected to', impactDirection: 'none' },
  { key: 'supports', name: 'Supports', inverseName: 'Supported by', impactDirection: 'upstream' },
  { key: 'protected_by', name: 'Protected by', inverseName: 'Protects', impactDirection: 'downstream' },
  { key: 'backed_up_by', name: 'Backed up by', inverseName: 'Backs up', impactDirection: 'downstream' },
  { key: 'located_at', name: 'Located at', inverseName: 'Location of', impactDirection: 'none' },
  { key: 'uses', name: 'Uses', inverseName: 'Used by', impactDirection: 'downstream' },
  { key: 'member_of', name: 'Member of', inverseName: 'Contains', impactDirection: 'downstream' },
  { key: 'manages', name: 'Manages', inverseName: 'Managed by', impactDirection: 'upstream' },
  { key: 'monitored_by', name: 'Monitored by', inverseName: 'Monitors', impactDirection: 'none' },
];

export const KB_CATEGORY_SEEDS = [
  { key: 'noc_procedures', name: 'NOC Procedures', domain: 'noc' as const },
  { key: 'soc_procedures', name: 'SOC Procedures', domain: 'soc' as const },
  { key: 'amc_procedures', name: 'AMC & Field Procedures', domain: 'amc' as const },
  { key: 'runbooks', name: 'Runbooks', domain: 'general' as const },
  { key: 'troubleshooting', name: 'Troubleshooting Guides', domain: 'general' as const },
  { key: 'known_errors', name: 'Known Errors', domain: 'general' as const },
  { key: 'customer_procedures', name: 'Customer-Specific Procedures', domain: 'general' as const },
  { key: 'faq', name: 'FAQs', domain: 'general' as const },
];
