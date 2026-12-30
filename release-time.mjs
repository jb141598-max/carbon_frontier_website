// The server always receives epoch seconds. Only the owner dashboard uses civil time.
export const pacific="America/Los_Angeles", nz="Pacific/Auckland";
export const names=new Map([
  [pacific,"Los Angeles / PT"],[nz,"Auckland / NZ"],["UTC","UTC"],
  ["America/Denver","Denver / MT"],["America/Chicago","Chicago / CT"],
  ["America/New_York","New York / ET"],["Europe/London","London"],
  ["Australia/Sydney","Sydney"],["Asia/Tokyo","Tokyo"]
]);
export const zoneName=zone=>names.get(zone) || zone.replaceAll("_"," ").replaceAll("/", " / ");

const clocks=new Map();
export function wallTime(seconds,timeZone) {
  if(!clocks.has(timeZone)) clocks.set(timeZone,new Intl.DateTimeFormat("en-CA",{
    timeZone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"
  }));
  const parts=Object.fromEntries(clocks.get(timeZone).formatToParts(seconds*1000).map(p=>[p.type,p.value]));
  return parts.year+"-"+parts.month+"-"+parts.day+"T"+parts.hour+":"+parts.minute;
}

export function instants(value,zone) {
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return [];
  const nominal=Date.parse(value+"Z")/1000;
  if(!Number.isFinite(nominal)) return [];
  // Sample both sides of a clock change, then round-trip each possible offset.
  // A skipped minute has no matches. A repeated one has two distinct instants.
  const times=new Set();
  for(const sample of [nominal-86400,nominal,nominal+86400]) {
    const offset=Date.parse(wallTime(sample,zone)+"Z")/1000-sample;
    const candidate=nominal-offset;
    if(Number.isFinite(candidate) && wallTime(candidate,zone)===value) times.add(candidate);
  }
  return [...times].sort((a,b)=>a-b);
}

export function displayTime(seconds,timeZone) {
  return new Intl.DateTimeFormat("en-US",{timeZone,weekday:"short",month:"short",day:"numeric",
    year:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"shortOffset"}).format(seconds*1000);
}
