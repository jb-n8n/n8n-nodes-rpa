// Fictional product notices and holds for the demo portal. Not real bulletins.
// Bulletin numbers are fixed so the n8n evidence check and the tests can assert on them;
// dates are relative to today so the digest always has something new to lead with.
const NOTICES = [
  { bulletin: 'N26-0417', daysAgo: 0, type: 'Hold', models: 'Acme Strider 200',
    title: 'Lid latch may not close fully',
    detail: 'The lid latch may not fully close after repeated use. Do not ship affected new or refurbished units until the latch assembly is replaced. Parts ship to partners within 5 business days.' },
  { bulletin: 'N26-0412', daysAgo: 0, type: 'Notice', models: 'Acme Hauler 1500 (2025-2026 builds)',
    title: 'Access panel may open in transit',
    detail: 'A panel latch cable can be routed incorrectly at the factory, allowing the access panel to open unexpectedly. Partners will inspect and reroute the cable. Remedy available now; customer letters mail next week.' },
  { bulletin: 'N26-0398', daysAgo: 3, type: 'Notice', models: 'Acme Ridgeback 1500',
    title: 'Status display may go blank',
    detail: 'A software fault can cause the status display to go blank at start-up, so warning lamps and readings are not shown. Partners will reprogram the display module (about 30 minutes).' },
  { bulletin: 'N26-0391', daysAgo: 6, type: 'Hold', models: 'Acme Volta 300',
    title: 'Battery door hinge can seize in cold weather',
    detail: 'Below -25 C the battery door hinge may seize and prevent charging. Hold new-unit shipments in affected regions until the updated hinge is installed.' },
  { bulletin: 'N26-0384', daysAgo: 11, type: 'Notice', models: 'Acme Harbor 100',
    title: 'Safety warning label incorrect',
    detail: 'The safety warning label may be printed in English only, which does not meet bilingual labelling requirements. Partners will install a bilingual label.' },
  { bulletin: 'N26-0376', daysAgo: 18, type: 'Notice', models: 'Acme Mesa 400',
    title: 'Camera image may not display',
    detail: 'The camera image may not display when the unit wakes from standby. Partners will update the firmware. Some units can be updated over the network.' },
  { bulletin: 'N26-0369', daysAgo: 25, type: 'Notice', models: 'Acme Pioneer 250',
    title: 'Pump module may fail',
    detail: 'A pump module seal may leak internally, which can cause the unit to stop. Partners will replace the pump module. Interim loaner units are authorized.' },
];

// Technical Service Bulletins: a decoy page the agent should recognize as not what it was sent for.
const TSBS = [
  { bulletin: 'SB-26-081', title: 'Squeak from the housing at low temperature', models: 'Acme Voyager 100-300' },
  { bulletin: 'SB-26-077', title: 'Wireless charger intermittently inoperative', models: 'Acme Glacier 200' },
  { bulletin: 'SB-26-070', title: 'Display reboots during screen mirroring', models: 'Acme Strider 200' },
];

const iso = (d) => d.toISOString().slice(0, 10);

export function notices(now = new Date()) {
  return NOTICES.map(({ daysAgo, ...n }) => ({ ...n, date: iso(new Date(now.getTime() - daysAgo * 86400000)) }));
}
export const tsbs = () => TSBS;
export const BULLETINS = NOTICES.map((n) => n.bulletin);
