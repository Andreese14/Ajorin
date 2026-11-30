// /api/generate-brief.js
//
// Vercel serverless function. Any file in an /api folder at the root of
// your GitHub repo automatically becomes a live endpoint once deployed.
//
// Pipeline:
//   1. Google Places API  → real, current venues in the chosen city, across
//      three categories: food/coffee, shopping/local stores, activities
//   2. Gemini             → bundles them into day-by-day plans (not a flat
//      single pick), tailored to this specific person, and writes a genuinely
//      unique closing letter for this city (not a fill-in-the-blank template)
//
// Called from the frontend like:
//   fetch('/api/generate-brief', {
//     method: 'POST',
//     headers: { 'Content-Type': 'application/json' },
//     body: JSON.stringify({ city, profile })
//   })

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Use POST' });
  }

  const { city, profile: baseProfile, excludeNames, tripDuration, startDate, endDate, dayOffset, budgetMode, companions } = req.body || {};
  const profile = baseProfile && mergeCompanions(baseProfile, companions);

  if (!city || !profile) {
    return res.status(400).json({ error: 'Missing city or profile in request body' });
  }

  const GOOGLE_KEY = process.env.GOOGLE_PLACES_API_KEY;
  const GEMINI_KEY = process.env.GEMINI_API_KEY;

  if (!GOOGLE_KEY || !GEMINI_KEY) {
    return res.status(500).json({ error: 'Server is missing required API keys' });
  }

  try {
    // ── Step 1: Pull real, current venues across five categories ──
    const recreationQueries = await buildRecreationQueries(profile, city);
    const [foodResults, shopResults, activityResults, cultureResults, ...recreationResultSets] = await Promise.all([
      searchPlaces(buildFoodQuery(profile, city), GOOGLE_KEY),
      searchPlaces(buildShopQuery(profile, city), GOOGLE_KEY),
      searchPlaces(buildActivityQuery(profile, city), GOOGLE_KEY),
      searchPlaces(buildCultureQuery(profile, city), GOOGLE_KEY),
      ...recreationQueries.map(q => searchPlaces(q, GOOGLE_KEY))
    ]);
    const recreationResults = recreationResultSets.flat();

    const candidates = [...foodResults, ...shopResults, ...activityResults, ...cultureResults, ...recreationResults]
      .filter(p => p.businessStatus !== 'CLOSED_PERMANENTLY')
      // Budget mode drops the two most expensive tiers. Venues with no price data are kept.
      .filter(p => !budgetMode || p.priceLevel == null || p.priceLevel <= 2);

    if (candidates.length === 0) {
      return res.status(200).json({
        error: 'No current venues found for this city — falling back to default brief.',
        fallback: true
      });
    }

    // ── Step 2: Ask Gemini to bundle these into day-by-day plans + a real letter ──
    const trip = resolveTrip({ tripDuration, startDate, endDate, dayOffset });
    const dayCount = trip.dayCount;

    // Real-world context for the chosen dates: weather + live events.
    // Both are best-effort. If either source is unavailable we still return the itinerary.
    const geo = await geocodeCity(city);
    const [weather, events] = await Promise.all([
      geo && trip.dates.length ? fetchWeather(geo, trip.dates) : {},
      geo && trip.dates.length ? fetchEvents(geo, trip.dates, profile) : { list: [], source: null }
    ]);

    const matched = await matchWithGemini(profile, city, candidates, excludeNames || [], dayCount, trip.dates, weather, { budgetMode: !!budgetMode, companions: cleanCompanions(companions) });

    // Price tier per stop comes from Google Places data, attached in code (never from the model).
    (matched.days || []).forEach(day => {
      (day.stops || []).forEach(stop => {
        const c = candidates.find(x => x.name === stop.name);
        stop.price = c && c.priceLevel != null ? c.priceLevel : null;
      });
      day.costFeel = costFeel(day.stops || []);
    });
    // Arrival facts only on the first request for a trip, not on extensions
    if (!(parseInt(dayOffset, 10) > 0) && geo) matched.arrival = arrivalFacts(geo.country);
    matched.budgetMode = !!budgetMode;
    matched.companions = cleanCompanions(companions).map(c => c.name);

    // Attach dates, weather and events in code, not via the model, so they are always real data.
    (matched.days || []).forEach((day, i) => {
      const date = trip.dates[i];
      if (!date) return;
      day.date = date;
      if (weather[date]) day.weather = weather[date];
      day.events = events.list.filter(e => e.date === date).slice(0, 3);
    });
    matched.events = events.list;
    matched.eventsSource = events.source;
    matched.startDate = trip.dates[0] || null;
    matched.endDate = trip.dates[trip.dates.length - 1] || null;

    // Safety net: wherever Google Places has a real editorial summary for a
    // matched venue, prefer that over Gemini's guess — keeps "about this
    // place" grounded in real data whenever it exists.
    if (matched.days) {
      matched.days.forEach(day => {
        (day.stops || []).forEach(stop => {
          const realMatch = candidates.find(c => c.name === stop.name);
          if (realMatch && realMatch.summary) {
            stop.about = realMatch.summary;
          }
        });
      });
    }

    return res.status(200).json(matched);

  } catch (err) {
    console.error('generate-brief failed:', err);
    return res.status(500).json({ error: 'Something went wrong generating this brief.' });
  }
}

// ── Query builders ──

// Works out how many days to build, and which calendar dates they fall on.
// Real dates win over the length slider. Capped at 14 days per request on the free path;
// the "Get 7 More Days" extension continues from where the last request ended.
const MAX_DAYS = 14;

function parseISO(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return null;
  const t = new Date(d + 'T00:00:00Z');
  return isNaN(t.getTime()) ? null : t;
}
function toISO(t) { return t.toISOString().slice(0, 10); }
function addDays(t, n) { const x = new Date(t.getTime()); x.setUTCDate(x.getUTCDate() + n); return x; }

function resolveTrip({ tripDuration, startDate, endDate, dayOffset }) {
  const start = parseISO(startDate);
  const end = parseISO(endDate);
  const offset = Math.max(0, parseInt(dayOffset, 10) || 0);

  if (start) {
    let count;
    if (offset > 0) count = 7; // extension
    else if (end && end >= start) count = Math.round((end - start) / 86400000) + 1;
    else count = resolveDayCount(tripDuration);
    count = Math.max(1, Math.min(count, MAX_DAYS));
    const first = addDays(start, offset);
    const dates = Array.from({ length: count }, (_, i) => toISO(addDays(first, i)));
    return { dayCount: count, dates };
  }
  return { dayCount: resolveDayCount(tripDuration), dates: [] };
}

function resolveDayCount(tripDuration) {
  const d = (tripDuration || '').toLowerCase();
  if (d.includes('few days')) return 3;
  if (d.includes('one week')) return 7;
  if (d.includes('two weeks')) return 14;
  if (d.includes('month')) return 14; // capped. "Get 7 More Days" covers anything beyond this
  return 7; // sensible default if duration wasn't provided
}


// ── Price tiers, companions, arrival facts ──

const PRICE_TIERS = {
  PRICE_LEVEL_FREE: 0, PRICE_LEVEL_INEXPENSIVE: 1, PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3, PRICE_LEVEL_VERY_EXPENSIVE: 4
};

// "Day cost feel": the average tier of the stops that have price data, as $ symbols.
// This is a relative feel (local to the city), not a currency amount.
function costFeel(stops) {
  const tiers = stops.map(s => s.price).filter(t => t != null);
  const paid = tiers.filter(t => t > 0);
  if (!tiers.length) return null;
  if (!paid.length) return { symbols: 'Free', priced: tiers.length, total: stops.length };
  const avg = Math.max(1, Math.min(4, Math.round(paid.reduce((a, b) => a + b, 0) / paid.length)));
  return { symbols: '$'.repeat(avg), priced: tiers.length, total: stops.length };
}

function cleanCompanions(companions) {
  if (!Array.isArray(companions)) return [];
  return companions.slice(0, 4).map(c => ({
    name: String((c && c.name) || 'Travel buddy').slice(0, 30),
    interests: String((c && c.interests) || '').slice(0, 200),
    dietary: String((c && c.dietary) || '').slice(0, 100)
  }));
}

// Group trips: search for places that suit everyone, by merging interests and dietary needs.
function mergeCompanions(profile, companions) {
  const cs = cleanCompanions(companions);
  if (!cs.length) return profile;
  const join = (a, b) => [a, b].filter(Boolean).join(', ');
  return {
    ...profile,
    interests: cs.reduce((acc, c) => join(acc, c.interests), profile.interests || ''),
    dietary: cs.reduce((acc, c) => join(acc, c.dietary), profile.dietary || '')
  };
}

// Practical country facts. Static, and shown with a "double-check" note in the UI.
const COUNTRY_FACTS = {
  US: { country: 'United States', emergency: '911', plug: 'A / B', voltage: '120V' },
  CA: { country: 'Canada', emergency: '911', plug: 'A / B', voltage: '120V' },
  GB: { country: 'United Kingdom', emergency: '999 or 112', plug: 'G', voltage: '230V' },
  NG: { country: 'Nigeria', emergency: '112', plug: 'D / G', voltage: '230V' },
  GH: { country: 'Ghana', emergency: '112', plug: 'D / G', voltage: '230V' },
  KE: { country: 'Kenya', emergency: '999 or 112', plug: 'G', voltage: '240V' },
  ZA: { country: 'South Africa', emergency: '112 (mobile)', plug: 'M / N', voltage: '230V' },
  FR: { country: 'France', emergency: '112', plug: 'C / E', voltage: '230V' },
  DE: { country: 'Germany', emergency: '112', plug: 'C / F', voltage: '230V' },
  ES: { country: 'Spain', emergency: '112', plug: 'C / F', voltage: '230V' },
  IT: { country: 'Italy', emergency: '112', plug: 'C / F / L', voltage: '230V' },
  JP: { country: 'Japan', emergency: '110 police, 119 fire/ambulance', plug: 'A / B', voltage: '100V' },
  AE: { country: 'United Arab Emirates', emergency: '999', plug: 'G', voltage: '230V' },
  MX: { country: 'Mexico', emergency: '911', plug: 'A / B', voltage: '127V' },
  AU: { country: 'Australia', emergency: '000', plug: 'I', voltage: '230V' },
  IN: { country: 'India', emergency: '112', plug: 'C / D / M', voltage: '230V' }
};
function arrivalFacts(countryCode) {
  return COUNTRY_FACTS[countryCode] || null;
}

// ── Dates, weather and events ──

async function fetchJSON(url, opts = {}, ms = 6000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Open-Meteo geocoding: free, no key.
async function geocodeCity(city) {
  const name = String(city).split(',')[0].trim();
  const data = await fetchJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=en&format=json`);
  const g = data && data.results && data.results[0];
  if (!g) return null;
  return { lat: g.latitude, lon: g.longitude, country: g.country_code || '', name: g.name };
}

const WMO = (c) => {
  if (c === 0) return { label: 'Clear', icon: '☀️', wet: false };
  if (c <= 2) return { label: 'Partly cloudy', icon: '⛅', wet: false };
  if (c === 3) return { label: 'Overcast', icon: '☁️', wet: false };
  if (c === 45 || c === 48) return { label: 'Foggy', icon: '🌫️', wet: false };
  if (c >= 51 && c <= 57) return { label: 'Drizzle', icon: '🌦️', wet: true };
  if (c >= 61 && c <= 67) return { label: 'Rain', icon: '🌧️', wet: true };
  if (c >= 71 && c <= 77) return { label: 'Snow', icon: '❄️', wet: true };
  if (c >= 80 && c <= 82) return { label: 'Showers', icon: '🌧️', wet: true };
  if (c >= 85 && c <= 86) return { label: 'Snow showers', icon: '🌨️', wet: true };
  if (c >= 95) return { label: 'Thunderstorms', icon: '⛈️', wet: true };
  return { label: 'Mixed', icon: '🌤️', wet: false };
};

// Open-Meteo forecasts reach about 16 days ahead. Dates beyond that simply get no weather
// (the UI says so); we never guess.
async function fetchWeather(geo, dates) {
  if (!dates.length) return {};
  const today = toISO(new Date());
  const limit = toISO(addDays(new Date(), 15));
  const usable = dates.filter(d => d >= today && d <= limit);
  if (!usable.length) return {};
  const fahrenheit = geo.country === 'US';
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
    `&temperature_unit=${fahrenheit ? 'fahrenheit' : 'celsius'}&timezone=auto` +
    `&start_date=${usable[0]}&end_date=${usable[usable.length - 1]}`;
  const data = await fetchJSON(url);
  const d = data && data.daily;
  if (!d || !d.time) return {};
  const out = {};
  d.time.forEach((date, i) => {
    const w = WMO(d.weather_code[i]);
    out[date] = {
      label: w.label, icon: w.icon, wet: w.wet || (d.precipitation_probability_max[i] || 0) >= 60,
      high: Math.round(d.temperature_2m_max[i]), low: Math.round(d.temperature_2m_min[i]),
      rain: d.precipitation_probability_max[i] ?? null, unit: fahrenheit ? 'F' : 'C'
    };
  });
  return out;
}

// Maps the person's saved interests to event categories, then scores real events against them.
// Events come from Ticketmaster's Discovery API (needs TICKETMASTER_API_KEY).
// Coverage is strongest in the US, Canada, UK and Europe. Where there is no coverage,
// we return an empty list and say so. Events are never invented.
const INTEREST_MAP = [
  { re: /tennis|golf|football|basketball|soccer|live sports|team sports|sports|skiing/, segment: 'Sports', reason: 'live sports' },
  { re: /nightlife|live music|music|concert|dj|jazz/, segment: 'Music', reason: 'live music' },
  { re: /museum|history|art|theatre|theater|culture|comedy|creative/, segment: 'Arts & Theatre', reason: 'arts and culture' },
  { re: /film|movie|cinema/, segment: 'Film', reason: 'film' }
];

function interestSegments(profile) {
  const text = [profile.interests, profile.culture_draw, profile.budget, profile.becoming].join(' ').toLowerCase();
  const hits = INTEREST_MAP.filter(m => m.re.test(text));
  // Everyone gets a little music + arts so the list is never empty for a thin profile
  const defaults = INTEREST_MAP.filter(m => m.segment === 'Music' || m.segment === 'Arts & Theatre');
  return { matched: hits, queried: Array.from(new Set([...hits, ...defaults].map(m => m.segment))).slice(0, 4), all: [...hits, ...defaults] };
}

async function fetchEvents(geo, dates, profile) {
  const key = process.env.TICKETMASTER_API_KEY;
  if (!key || !dates.length) return { list: [], source: null };
  const { matched, queried } = interestSegments(profile);
  const start = `${dates[0]}T00:00:00Z`;
  const end = `${dates[dates.length - 1]}T23:59:59Z`;

  const results = await Promise.all(queried.map(seg => {
    const url = 'https://app.ticketmaster.com/discovery/v2/events.json?' + new URLSearchParams({
      apikey: key, latlong: `${geo.lat},${geo.lon}`, radius: '40', unit: 'miles',
      startDateTime: start, endDateTime: end, segmentName: seg, size: '12', sort: 'relevance,desc', locale: '*'
    });
    return fetchJSON(url);
  }));

  const seen = new Set();
  const list = [];
  results.forEach((r, i) => {
    const seg = queried[i];
    const isMatch = matched.some(m => m.segment === seg);
    const reason = (matched.find(m => m.segment === seg) || {}).reason;
    ((r && r._embedded && r._embedded.events) || []).forEach(ev => {
      if (!ev.id || seen.has(ev.id)) return;
      seen.add(ev.id);
      const date = ev.dates && ev.dates.start && ev.dates.start.localDate;
      if (!date) return;
      const venue = ev._embedded && ev._embedded.venues && ev._embedded.venues[0];
      const price = ev.priceRanges && ev.priceRanges[0];
      const cls = ev.classifications && ev.classifications[0];
      list.push({
        id: ev.id,
        name: ev.name,
        date,
        time: ev.dates.start.localTime ? ev.dates.start.localTime.slice(0, 5) : '',
        venue: venue ? venue.name : '',
        category: (cls && cls.genre && cls.genre.name && cls.genre.name !== 'Undefined') ? cls.genre.name : seg,
        url: ev.url,
        price: price ? { min: Math.round(price.min), max: Math.round(price.max), currency: price.currency } : null,
        // Real signal only: this came from a category the person's interests map to
        match: isMatch ? `Because you like ${reason}` : null,
        score: isMatch ? 2 : 1
      });
    });
  });
  list.sort((a, b) => b.score - a.score || a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  return { list: list.slice(0, 30).map(({ score, ...e }) => e), source: 'Ticketmaster' };
}

function buildFoodQuery(profile, city) {
  const dietary = (profile.dietary || '').toLowerCase();
  const foodPref = profile.food || '';
  if (dietary.includes('vegetarian') || dietary.includes('vegan')) {
    return `best vegetarian and vegan friendly restaurants and cafes in ${city}`;
  }
  if (foodPref.includes('Street food')) return `best street food and local food spots in ${city}`;
  if (foodPref.includes('Michelin') || foodPref.includes('fine dining')) return `best fine dining restaurants in ${city}`;
  return `best local restaurants and cafes in ${city}`;
}

function buildShopQuery(profile, city) {
  const interests = (profile.interests || '').toLowerCase();
  if (interests.includes('book')) return `best independent bookstores in ${city}`;
  if (interests.includes('thrift') || interests.includes('vintage')) return `best vintage and thrift shops in ${city}`;
  return `best local markets and independent shops in ${city}`;
}

function buildActivityQuery(profile, city) {
  const draw = profile.culture_draw || '';
  if (draw.includes('Museums')) return `best museums and historic sites in ${city}`;
  if (draw.includes('nightlife')) return `best live music and nightlife spots in ${city}`;
  if (draw.includes('Markets')) return `best local markets and everyday neighborhoods in ${city}`;
  if (draw.includes('Nature')) return `best parks and quiet natural spaces in ${city}`;
  return `top rated things to do in ${city}`;
}

async function buildRecreationQueries(profile, city) {
  const interests = (profile.interests || '').toLowerCase();
  const pace = (profile.pace || '').toLowerCase();

  const matches = [];
  if (interests.includes('tennis')) matches.push(`public tennis courts in ${city}`);
  if (interests.includes('golf')) matches.push(`public golf courses in ${city}`);
  if (interests.includes('hiking')) matches.push(`best hiking trails near ${city}`);
  if (interests.includes('running')) matches.push(`best running routes and trails in ${city}`);
  if (interests.includes('cycling')) matches.push(`bike trails and cycling routes in ${city}`);
  if (interests.includes('yoga') || interests.includes('pilates')) matches.push(`yoga and pilates studios in ${city}`);
  if (interests.includes('water sports')) matches.push(`water sports and paddleboarding in ${city}`);
  if (interests.includes('skiing')) matches.push(`ski resorts near ${city}`);
  if (interests.includes('climbing')) matches.push(`rock climbing gyms in ${city}`);
  if (interests.includes('camping')) matches.push(`campgrounds near ${city}`);
  if (interests.includes('beaches')) matches.push(`best beaches near ${city}`);
  if (interests.includes('photography')) matches.push(`most photogenic spots and viewpoints in ${city}`);
  if (interests.includes('board games') || interests.includes('trivia')) matches.push(`board game cafes and trivia nights in ${city}`);
  if (interests.includes('live sports')) matches.push(`sports bars and stadiums in ${city}`);
  if (interests.includes('team sports')) matches.push(`recreational sports leagues and fields in ${city}`);
  if (interests.includes('wellness') || interests.includes('spa')) matches.push(`spas and wellness centers in ${city}`);

  if (matches.length === 0) {
    matches.push(pace.includes('walk') ? `best walkable parks and green spaces in ${city}` : `popular outdoor activities in ${city}`);
  }

  // Cap at 3 distinct recreation searches so this doesn't balloon API calls if someone selects many interests
  return matches.slice(0, 3);
}

function buildCultureQuery(profile, city) {
  const cultures = (profile.cultures || '').toLowerCase();

  if (cultures.includes('african american') || cultures.includes('black american')) {
    return `Black-owned restaurants and businesses in ${city}`;
  }
  if (cultures.includes('african heritage')) {
    return `African restaurants and African diaspora community spots in ${city}`;
  }
  if (cultures.includes('caribbean')) {
    return `Caribbean restaurants and markets in ${city}`;
  }
  if (cultures.includes('latino') || cultures.includes('hispanic') || cultures.includes('central american')) {
    return `Latin American and Hispanic restaurants and markets in ${city}`;
  }
  if (cultures.includes('arab') || cultures.includes('middle eastern')) {
    return `Middle Eastern and Arab restaurants and markets in ${city}`;
  }
  if (cultures.includes('east asian')) {
    return `East Asian restaurants and markets in ${city}`;
  }
  if (cultures.includes('south asian')) {
    return `South Asian restaurants and markets in ${city}`;
  }
  if (cultures.includes('southeast asian')) {
    return `Southeast Asian restaurants and markets in ${city}`;
  }
  if (cultures.includes('indigenous') || cultures.includes('native')) {
    return `Indigenous and Native-owned businesses and cultural sites in ${city}`;
  }
  if (cultures.includes('eastern european')) {
    return `Eastern European restaurants and markets in ${city}`;
  }
  if (cultures.includes('western european') || cultures.includes('northern european') || cultures.includes('southern european')) {
    return `European restaurants and specialty markets in ${city}`;
  }
  if (cultures.includes('pacific islander')) {
    return `Pacific Islander restaurants and cultural spots in ${city}`;
  }
  // No specific heritage signal — fall back to a general cultural/community search
  return `cultural centers and community organizations in ${city}`;
}

async function searchPlaces(query, apiKey) {
  const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.rating,places.businessStatus,places.editorialSummary,places.types,places.priceLevel'
    },
    body: JSON.stringify({ textQuery: query, maxResultCount: 18 })
  });

  if (!response.ok) {
    console.error('Places API error:', await response.text());
    return [];
  }

  const data = await response.json();
  return (data.places || []).map(p => ({
    name: p.displayName?.text || 'Unknown',
    address: p.formattedAddress || '',
    rating: p.rating || null,
    businessStatus: p.businessStatus || 'OPERATIONAL',
    summary: p.editorialSummary?.text || '',
    priceLevel: PRICE_TIERS[p.priceLevel] ?? null
  }));
}

async function matchWithGemini(profile, city, candidates, excludeNames, dayCount, dates, weather, opts = {}) {
  const firstName = (profile.name || '').trim().split(/\s+/)[0] || 'Traveler';
  const isExtension = excludeNames && excludeNames.length > 0;

  const exclusionBlock = isExtension
    ? `\n\nIMPORTANT: This person already has an itinerary using these venues — do NOT reuse any of them, pick entirely different ones from the list below:\n${JSON.stringify(excludeNames, null, 2)}\n`
    : '';

  const dayContext = (dates || []).map((d, i) => {
    const w = weather && weather[d];
    const dow = new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    return `Day ${i + 1}: ${dow} ${d}` + (w ? ` — ${w.label}, high ${w.high}\u00b0${w.unit}, ${w.rain ?? 0}% chance of rain${w.wet ? ' (WET DAY)' : ''}` : '');
  }).join('\n');
  const dateBlock = dayContext
    ? `\n\nThe trip runs on these real dates. Use them: on a WET DAY lean toward indoor or covered stops, on clear days lean outdoors, and let the day of the week shape the plan (weekend markets, quieter weekdays). Never state a weather figure yourself; the app shows it.\n${dayContext}\n`
    : '';

  const groupBlock = (opts.companions && opts.companions.length)
    ? `\n\nThis is a GROUP trip. ${firstName} is travelling with: ${opts.companions.map(c => c.name + (c.interests ? ' (into ' + c.interests + ')' : '') + (c.dietary ? ' (dietary: ' + c.dietary + ')' : '')).join('; ')}. Pick stops that work for everyone, balance whose tastes lead from day to day, respect every dietary need, and in each "why" say who the stop is especially for (e.g. "for Maya's love of museums").\n`
    : '';
  const budgetBlock = opts.budgetMode
    ? `\n\nBUDGET MODE is on: prefer free and low-cost venues, favour markets, parks, walks and street food over splurges, and say in the "why" when a pick is easy on the wallet.\n`
    : '';

  const prompt = `You are Ajorin, a personalized travel discovery assistant. Your voice is warm, specific, and conversational — like a knowledgeable local friend, never a generic travel guide. Never say "Day 1: Where to eat" type labels — write like you're texting a friend a real plan.

A user named ${firstName} has this saved profile:
${JSON.stringify(profile, null, 2)}

Here is a real, current list of venues in ${city} (from Google Places, so these are genuinely open right now):
${JSON.stringify(candidates, null, 2)}
${exclusionBlock}${dateBlock}${groupBlock}${budgetBlock}
Build a ${dayCount}-day plan using ONLY the venues in the list above — never invent places not listed. Each day should bundle 5 real stops that make sense together for that day (a coffee spot, a meal, a shop or market, an activity or landmark, and one "local secret" pick), written with a short, warm reason each was picked for ${firstName} specifically. Do not repeat the same venue across different days.

If this person's profile states a specific culture or heritage, treat that as a real signal — actively look for and prioritize any venues in the list above that connect to it (restaurants, markets, cultural spots), rather than defaulting only to generic popular picks. Don't force it if nothing relevant exists in the list, but don't ignore it either.

For each stop, also include a short factual "about" line (1 sentence, what the place actually is) — use the venue's real summary from the list above if one exists; if it doesn't, write a brief, honest factual description based only on its name and category, without inventing specific claims you can't support.

Also write a short, genuinely unique closing letter "from" ${city} itself — personal, specific to what this profile seems to actually want, NOT a generic "you came looking for X" template. Make it feel like it could only be written for ${city}, referencing something true and specific about the city's actual character.

Return STRICT JSON, no markdown, no commentary, in exactly this shape:

{
  "days": [
    {
      "theme": "A short, warm 4-6 word theme for this day",
      "stops": [
        { "type": "Coffee", "label": "A natural, varied phrase for how the day starts (e.g. 'Wake Up', 'Morning Walk', 'Slow Start', 'First Stop') \u2014 vary this across days, don't always say 'Coffee'", "name": "Venue Name From The List", "why": "One warm sentence, specific to ${firstName}", "about": "One factual sentence about what this place is" },
        { "type": "Food", "label": "A natural phrase for this meal stop", "name": "Venue Name From The List", "why": "One warm sentence", "about": "One factual sentence" },
        { "type": "Shopping", "label": "A natural phrase for this shopping stop", "name": "Venue Name From The List", "why": "One warm sentence", "about": "One factual sentence" },
        { "type": "Activity", "label": "A natural phrase for this activity, tailored to what this specific stop actually is (e.g. 'Tennis Time', 'Museum Hour', 'Trail Walk') \u2014 not a generic word", "name": "Venue Name From The List", "why": "One warm sentence", "about": "One factual sentence" },
        { "type": "Secret", "label": "Local Secret", "name": "Venue Name From The List", "why": "One warm sentence explaining why this is the standout, lesser-known pick of the day", "about": "One factual sentence" }
      ]
    }
  ],
  "letter": "The genuinely unique closing letter text, 3-5 sentences, in ${city}'s own voice."
}

The "type" field must always be exactly one of: Coffee, Food, Shopping, Activity, Secret \u2014 this is used internally and never shown to the user. The "label" field is what the user actually sees, so make it warm and specific to that exact stop, not a repeated generic word. Include exactly ${dayCount} day objects, each with exactly 5 stops.`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${process.env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    }
  );

  if (!response.ok) {
    throw new Error('Gemini API error: ' + await response.text());
  }

  const data = await response.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!text) throw new Error('Gemini returned no content');

  return JSON.parse(text);
}
