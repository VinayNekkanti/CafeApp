import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const { query, location, history, lastPreferences } = await req.json();

    if (!query) {
      return new Response(JSON.stringify({ error: 'Query is required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const userLat = location?.latitude ?? 33.6405;
    const userLon = location?.longitude ?? -117.8443;

    // 1. Initialize Supabase Client
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // 2. Fetch cafes & hours from DB
    const { data: cafes, error: cafesError } = await supabase
      .from('v_cafes_with_ratings')
      .select('*');

    if (cafesError) throw cafesError;

    // Users only see student-reported crowd levels (latest report per café),
    // merged onto each café the same way the app's getCafes() does.
    const { data: studentCrowd, error: studentCrowdError } = await supabase
      .from('v_student_crowd_status')
      .select('cafe_id, student_crowd_level, student_crowd_updated_at');

    if (studentCrowdError) throw studentCrowdError;

    const studentCrowdMap: Record<string, any> = {};
    studentCrowd.forEach((s: any) => {
      studentCrowdMap[s.cafe_id] = s;
    });
    cafes.forEach((cafe: any) => {
      cafe.student_crowd_level = studentCrowdMap[cafe.id]?.student_crowd_level ?? null;
      cafe.student_crowd_updated_at = studentCrowdMap[cafe.id]?.student_crowd_updated_at ?? null;
    });

    const { data: hours, error: hoursError } = await supabase
      .from('cafe_hours')
      .select('*');

    if (hoursError) throw hoursError;

    const hoursMap: Record<string, any[]> = {};
    hours.forEach((h: any) => {
      if (!hoursMap[h.cafe_id]) {
        hoursMap[h.cafe_id] = [];
      }
      hoursMap[h.cafe_id].push(h);
    });

    const openAiApiKey = Deno.env.get('OPENAI_API_KEY');
    if (!openAiApiKey) {
      throw new Error('OPENAI_API_KEY is not configured on the server.');
    }

    // Cheap, current model — good fit for a short classify-then-explain workload.
    const model = 'gpt-5.6-luna';

    // Build context-aware prompt using lastPreferences and recent message turns
    const recentTurns = (history || []).slice(-4).map((m: any) => `${m.sender}: ${m.text}`).join('\n');

    const extractSystemPrompt = `You are an AI Assistant for people seeking café spots. The most common use case is studying, but users may also ask for cafés to just visit.
Classify the user message into one of these intents:
- "general_chat": Casual greetings or non-recommendation remarks (e.g. "hi", "hello", "thanks", "what can you do?")
- "recommend_cafe": A new request for café recommendations (the user has NOT named a specific café)
- "cafe_lookup": The user names a SPECIFIC café (by name) and asks about it — e.g. its distance from them, its hours, how crowded/busy/full it currently is, or when its crowd/seating info was last updated. Any question about a named café's seating availability, occupancy, or "how busy is X" is "cafe_lookup", not "recommend_cafe".
- "modify_recommendation": Modifying a prior recommendation (e.g. "only give me one", "make it closer", "somewhere less crowded")
- "clarification": Asking for details or clarifying a prior answer

Return JSON strictly matching this schema:
{
  "intent": "general_chat" | "recommend_cafe" | "cafe_lookup" | "modify_recommendation" | "clarification",
  "cafe_name_reference": string or null (ONLY for "cafe_lookup" — the café name exactly as the user referred to it, verbatim from their message. Null for every other intent.),
  "max_results": integer or null (the exact number the user asks for — "give me one" -> 1, "show two" -> 2, "show me 5" -> 5, "as many as you can" -> 999. Default null when unspecified.),
  "wifi_required": boolean or null,
  "max_distance_miles": number or null (e.g. "within 2 miles" -> 2),
  "open_now_required": boolean or null,
  "preferred_crowd_levels": array of ("Low" | "Moderate" | "Busy" | "Full") or null,
  "quietness": ("Quiet" | "Moderate" | "Loud") or null,
  "sort_by": ("distance" | "crowd" | "quietness" | "aesthetics" | "rating" | "default") or null
}

Rules:
1. Greetings ("hi", "hello", "thanks") MUST have intent = "general_chat" and max_results = 0.
2. If previous preferences exist (${JSON.stringify(lastPreferences || {})}), preserve them unless the user explicitly overrides them.
3. Never guess or invent a café name for "cafe_name_reference" — only extract one that the user actually typed.`;

    let preferences: any = { intent: 'recommend_cafe', max_results: 3 };
    let preferencesExtracted = false;

    // Preference extraction — Chat Completions only. (The Responses API branch this
    // used to try first sent an invalid response_format for that endpoint and parsed
    // a payload shape that endpoint doesn't return, so it silently never worked and
    // every request fell back to these hardcoded defaults regardless of the query.)
    try {
      const chatRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${openAiApiKey}`,
        },
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          // This is reasoning-family model; a quick classification task needs none
          // of its default reasoning depth — keeps it fast and cheap.
          reasoning_effort: 'low',
          messages: [
            { role: 'system', content: extractSystemPrompt },
            { role: 'user', content: `Recent context:\n${recentTurns}\n\nCurrent user message: "${query}"` },
          ],
        }),
      });

      if (chatRes.ok) {
        const chatData = await chatRes.json();
        const content = chatData.choices?.[0]?.message?.content;
        if (content) {
          preferences = JSON.parse(content);
          preferencesExtracted = true;
        }
      } else {
        console.warn('OpenAI preference extraction failed:', chatRes.status, await chatRes.text());
      }
    } catch (e) {
      console.warn('OpenAI preference extraction API call error, using default preferences:', e);
    }

    // Merge previous preferences if intent is modify_recommendation
    if (preferences.intent === 'modify_recommendation' && lastPreferences) {
      preferences = {
        ...lastPreferences,
        ...preferences,
        // A modify turn that doesn't mention a count (e.g. "make it closer") would
        // otherwise overwrite a previously requested count with the schema's null
        // default, silently resetting it — so keep the prior count unless the model
        // actually returned a new one this turn.
        max_results: preferences.max_results ?? lastPreferences.max_results,
        wifi_required: preferences.wifi_required ?? lastPreferences.wifi_required,
        max_distance_miles: preferences.max_distance_miles ?? lastPreferences.max_distance_miles,
        open_now_required: preferences.open_now_required ?? lastPreferences.open_now_required,
        preferred_crowd_levels: preferences.preferred_crowd_levels ?? lastPreferences.preferred_crowd_levels,
        quietness: preferences.quietness ?? lastPreferences.quietness,
      };
    }

    // Handle General Chat (no cards)
    if (preferences.intent === 'general_chat') {
      console.log('[AI] mode=OPENAI payload=', JSON.stringify({
        intent: 'general_chat',
        max_results: 0,
        filters: {},
        candidate_count: cafes.length,
        selected_cafe_ids: [],
        preferences_extracted: preferencesExtracted,
        ai_mode: 'OPENAI',
      }));

      return new Response(
        JSON.stringify({
          preferences,
          recommendations: [],
          explanation: "Hi! Tell me what kind of study spot you're looking for — for example, quiet, close by, good Wi-Fi, or not too crowded.",
          is_exact_match: true,
          ai_mode: 'OPENAI',
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Handle a lookup about one specific, named café (distance / hours / seating
    // availability / when that seating score was last updated). Kept fully
    // separate from the recommend_cafe scoring pipeline below — this is a
    // single-café facts answer, not a ranked list.
    if (preferences.intent === 'cafe_lookup') {
      const hasUserLocation = location?.latitude != null && location?.longitude != null;
      const matchedCafe = findCafeByName(preferences.cafe_name_reference || query, cafes);

      let explanation = '';
      let recommendations: any[] = [];
      let lookupExactMatch = false;

      if (!matchedCafe) {
        explanation = preferences.cafe_name_reference
          ? `I couldn't find a café called "${preferences.cafe_name_reference}" in our database. Could you check the spelling, or ask me for recommendations instead?`
          : `I couldn't tell which café you meant. Could you name the café you're asking about?`;
      } else {
        lookupExactMatch = true;
        recommendations = [matchedCafe];
        const cafeHours = hoursMap[matchedCafe.id] || [];
        const { todayStatus, weekList } = getCafeHoursSummary(cafeHours);
        const distanceMiles = hasUserLocation
          ? getDistance(userLat, userLon, matchedCafe.latitude, matchedCafe.longitude)
          : null;

        const facts: Record<string, any> = {
          name: matchedCafe.name,
          address: matchedCafe.address,
          hours_today: todayStatus,
          hours_full_week: weekList,
          seating_availability_score: matchedCafe.student_crowd_level != null ? `${matchedCafe.student_crowd_level}/10` : 'not yet reported',
          seating_availability_last_updated: formatCrowdAge(matchedCafe.student_crowd_updated_at),
        };
        if (distanceMiles != null) {
          facts.distance_from_user_miles = Math.round(distanceMiles * 10) / 10;
        } else {
          facts.distance_from_user = 'unavailable — user location was not provided, so do not mention or estimate a distance';
        }

        const lookupPrompt = `You are the Café Study Spot Assistant for UC Irvine students. A user asked about one specific café.

User query: "${query}"
Café facts (verified from the database): ${JSON.stringify(facts)}

Rules:
1. ONLY state the verified facts provided above. Never invent hours, distance, or a seating score that isn't given.
2. If distance_from_user_miles is missing, do not mention distance at all — do not apologize for it either, just omit it.
3. Directly answer what the user asked; you don't need to restate every fact if they only asked about one thing, but keep the answer accurate.
4. If seating_availability_last_updated shows no recent update, or one more than 30 minutes old, briefly note that the seating status may be outdated.
5. Keep the answer concise (under 120 tokens), plain and conversational — no markdown headers.`;

        try {
          const lookupRes = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openAiApiKey}`,
            },
            body: JSON.stringify({
              model,
              reasoning_effort: 'low',
              max_completion_tokens: 400,
              messages: [
                { role: 'system', content: 'You answer questions about one specific cafe using database facts only.' },
                { role: 'user', content: lookupPrompt },
              ],
            }),
          });

          if (lookupRes.ok) {
            const lookupData = await lookupRes.json();
            explanation = lookupData.choices?.[0]?.message?.content || '';
            if (!explanation) {
              console.warn('Cafe lookup generation returned empty content:', JSON.stringify(lookupData).slice(0, 800));
            }
          } else {
            console.warn('Cafe lookup generation failed:', lookupRes.status, await lookupRes.text());
          }
        } catch (e) {
          console.warn('Cafe lookup generation API error:', e);
        }

        if (!explanation) {
          // Deterministic fallback so a flaky LLM call never breaks this feature.
          const parts = [`**${matchedCafe.name}**`, todayStatus, `Seating availability: ${facts.seating_availability_score} (${facts.seating_availability_last_updated})`];
          if (distanceMiles != null) parts.push(`About ${Math.round(distanceMiles * 10) / 10} miles from you`);
          explanation = parts.join(' — ');
        }
      }

      console.log('[AI] mode=OPENAI payload=', JSON.stringify({
        intent: 'cafe_lookup',
        cafe_name_reference: preferences.cafe_name_reference,
        matched_cafe_id: matchedCafe?.id ?? null,
        has_user_location: hasUserLocation,
        ai_mode: 'OPENAI',
      }));

      return new Response(
        JSON.stringify({
          preferences,
          recommendations,
          explanation,
          is_exact_match: lookupExactMatch,
          ai_mode: 'OPENAI',
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Deterministic Hard Filtering & Scoring
    let isExactMatch = true;
    let scoredCafes = cafes
      .map((cafe: any) => {
        const cafeHours = hoursMap[cafe.id] || [];
        const scoreResult = calculateScoreLocally(cafe, cafeHours, userLat, userLon, preferences, true);
        return {
          cafe,
          score: scoreResult.score,
          excluded: scoreResult.excluded,
          distanceMiles: getDistance(userLat, userLon, cafe.latitude, cafe.longitude),
        };
      })
      .filter((c: any) => !c.excluded);

    // Zero match compromise fallback
    if (scoredCafes.length === 0) {
      isExactMatch = false;
      scoredCafes = cafes.map((cafe: any) => {
        const cafeHours = hoursMap[cafe.id] || [];
        const scoreResult = calculateScoreLocally(cafe, cafeHours, userLat, userLon, preferences, false);
        return {
          cafe,
          score: scoreResult.score,
          excluded: false,
          distanceMiles: getDistance(userLat, userLon, cafe.latitude, cafe.longitude),
        };
      });
    }

    // Sorting candidates
    scoredCafes.sort((a: any, b: any) => {
      if (preferences.sort_by === 'distance') {
        return a.distanceMiles - b.distanceMiles;
      }
      if (preferences.sort_by === 'crowd') {
        const getRank = (lvl: any) => {
          const num = parseInt(String(lvl), 10);
          if (!isNaN(num)) return num;
          const crowdRank: Record<string, number> = { Low: 2, Moderate: 5, Busy: 8, Full: 10 };
          return crowdRank[lvl] || 5;
        };
        const rankA = getRank(a.cafe.student_crowd_level);
        const rankB = getRank(b.cafe.student_crowd_level);
        if (rankA !== rankB) return rankA - rankB;
      }
      if (preferences.sort_by === 'quietness') {
        const quietA = Number(a.cafe.avg_quietness) || 0;
        const quietB = Number(b.cafe.avg_quietness) || 0;
        if (quietA !== quietB) return quietB - quietA;
      }
      return b.score - a.score;
    });

    // Honor whatever count the user asked for, capped only by how many cafés exist.
    const maxResults = Math.min(Math.max(preferences.max_results || 3, 1), cafes.length);
    const topCafes = scoredCafes.slice(0, maxResults).map((c: any) => c.cafe);

    console.log('[AI] mode=OPENAI payload=', JSON.stringify({
      intent: preferences.intent || 'recommend_cafe',
      max_results: maxResults,
      filters: {
        wifi_required: preferences.wifi_required,
        max_distance_miles: preferences.max_distance_miles,
        open_now_required: preferences.open_now_required,
        preferred_crowd_levels: preferences.preferred_crowd_levels,
        quietness: preferences.quietness,
      },
      candidate_count: cafes.length,
      selected_cafe_ids: topCafes.map((c: any) => c.id),
      preferences_extracted: preferencesExtracted,
      ai_mode: 'OPENAI',
      is_exact_match: isExactMatch,
    }));

    // Explanation Generation Call (Single concise explanation pass)
    let explanation = '';
    const explainPrompt = `You are the Café Study Spot Assistant for UC Irvine students.
Explain the recommended study spots to the user in 100-200 tokens.

User query: "${query}"
Is exact match: ${isExactMatch}
Cafés facts: ${JSON.stringify(topCafes.map((c: any) => ({
  name: c.name,
  address: c.address,
  wifi: c.wifi_available ? (c.wifi_quality || 'Available') : 'None',
  crowd: c.student_crowd_level ? `${c.student_crowd_level}/10` : 'Low',
  crowd_last_updated: formatCrowdAge(c.student_crowd_updated_at),
})))}

Rules:
1. ONLY state verified database facts provided above. Never invent hours or speeds.
2. If is exact match is false, clearly state: "I couldn't find an exact match for all requirements in our database, but here is the best available alternative:"
3. If a café's crowd_last_updated shows no recent update, or one more than 30 minutes old, briefly note that its crowd status may be outdated.
4. Keep explanation concise (100-200 tokens).`;

    try {
      const explainRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${openAiApiKey}`,
        },
        body: JSON.stringify({
          model,
          // GPT-5-family models reject the legacy `max_tokens` param (400), and as a
          // reasoning model they spend part of the completion budget on hidden
          // reasoning tokens before writing output — low effort + more headroom
          // keeps that from eating the whole budget and returning empty content.
          reasoning_effort: 'low',
          max_completion_tokens: 600,
          messages: [
            { role: 'system', content: 'You explain cafe recommendations using database facts only.' },
            { role: 'user', content: explainPrompt },
          ],
        }),
      });

      if (explainRes.ok) {
        const explainData = await explainRes.json();
        explanation = explainData.choices[0]?.message?.content || '';
        if (!explanation) {
          console.warn('Explanation generation returned empty content:', JSON.stringify(explainData).slice(0, 800));
        }
      } else {
        console.warn('Explanation generation failed:', explainRes.status, await explainRes.text());
      }
    } catch (e) {
      console.warn('Explanation generation API error:', e);
    }

    if (!explanation) {
      if (!isExactMatch) {
        explanation = `I couldn't find a café in our current database that matches all of those requirements, but here is the closest compromise option:\n\n`;
      } else {
        explanation = `Here are your top ${topCafes.length} café study spot recommendations:\n\n`;
      }
      topCafes.forEach((c: any, index: number) => {
        const crowd = c.student_crowd_level ? `${c.student_crowd_level}/10` : 'Low';
        const wifi = c.wifi_available ? `Wi-Fi (${c.wifi_quality || 'Available'})` : 'No Wi-Fi';
        explanation += `${index + 1}. **${c.name}** — **${crowd} crowd level** (${formatCrowdAge(c.student_crowd_updated_at)}), **${wifi}**.\n`;
      });
    }

    return new Response(
      JSON.stringify({
        preferences,
        recommendations: topCafes,
        explanation,
        is_exact_match: isExactMatch,
        ai_mode: 'OPENAI',
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});

function calculateScoreLocally(cafe: any, hours: any[], userLat: number, userLon: number, prefs: any, enforceHardFilters = true) {
  let excluded = false;
  const distanceMiles = getDistance(userLat, userLon, cafe.latitude, cafe.longitude);
  const maxDistLimit = prefs?.max_distance_miles ?? prefs?.max_distance;

  if (enforceHardFilters) {
    if (prefs?.wifi_required && !cafe.wifi_available) {
      excluded = true;
    }
    if (maxDistLimit && distanceMiles > maxDistLimit) {
      excluded = true;
    }
    const isNowRequired = prefs?.open_now_required ?? prefs?.open_now;
    if (isNowRequired) {
      // Server clock is UTC; cafés are all Southern California, so this must
      // read the day/time as they actually are locally — see getNowInCafeTimezone.
      const { dayOfWeek: day, minutesSinceMidnight: nowMinutes } = getNowInCafeTimezone();
      const isOpenNow = hours.some((h: any) => {
        if (h.day_of_week !== day) return false;
        const open = timeStrToMinutes(h.opening_time);
        const close = timeStrToMinutes(h.closing_time);
        return open != null && close != null && nowMinutes >= open && nowMinutes < close;
      });
      if (!isOpenNow) excluded = true;
    }
  }

  if (excluded) return { score: 0, excluded: true };

  // A. Distance
  let distScore = 100;
  if (distanceMiles > 0.2) {
    distScore = Math.max(0, 100 - ((distanceMiles - 0.2) / 4.8) * 100);
  }

  // B. Crowd level, boosted/penalized against any preferred crowd levels
  const crowdVal = cafe.student_crowd_level;
  const parsedCrowd = typeof crowdVal === 'number' ? crowdVal : parseInt(String(crowdVal), 10);
  let crowdScore = 50;
  if (!isNaN(parsedCrowd)) {
    crowdScore = Math.max(10, 100 - (parsedCrowd - 1) * 10);
  } else if (crowdVal === 'Low') crowdScore = 100;
  else if (crowdVal === 'Moderate') crowdScore = 75;
  else if (crowdVal === 'Busy') crowdScore = 35;
  else if (crowdVal === 'Full') crowdScore = 5;

  if (prefs?.preferred_crowd_levels?.length) {
    const bandOf = (n: number) => (n <= 3 ? 'Low' : n <= 6 ? 'Moderate' : n <= 8 ? 'Busy' : 'Full');
    const cafeBand = !isNaN(parsedCrowd) ? bandOf(parsedCrowd) : crowdVal;
    const matches = prefs.preferred_crowd_levels.includes(cafeBand);
    crowdScore = matches ? 100 : 15;
  }

  // C. Quietness, weighted toward the requested quietness level when given
  const quietVal = Number(cafe.avg_quietness) || 0;
  let quietScore = quietVal > 0 ? ((quietVal - 1) / 2) * 100 : 50;
  if (prefs?.quietness && quietVal > 0) {
    const targetVal = prefs.quietness === 'Quiet' ? 3 : prefs.quietness === 'Moderate' ? 2 : 1;
    quietScore = Math.max(0, 100 - Math.abs(quietVal - targetVal) * 50);
  }

  // D. Aesthetics
  const aesVal = Number(cafe.avg_aesthetics) || 0;
  const aesScore = aesVal > 0 ? ((aesVal - 1) / 4) * 100 : 50;

  // E. Wi-Fi
  let wifiScore = 0;
  if (cafe.wifi_available) {
    if (cafe.wifi_quality === 'Excellent') wifiScore = 100;
    else if (cafe.wifi_quality === 'Good') wifiScore = 80;
    else if (cafe.wifi_quality === 'Poor') wifiScore = 40;
    else wifiScore = 70;
  }

  const finalScore = distScore * 0.25 + crowdScore * 0.20 + quietScore * 0.20 + aesScore * 0.15 + wifiScore * 0.10 + 100 * 0.10;

  return {
    score: Math.round(finalScore),
    excluded: false,
  };
}

// "Last updated" is surfaced, never used to filter or score — see design discussion.
function formatCrowdAge(updatedAt?: string | null): string {
  if (!updatedAt) return 'no recent update';
  const diffMs = Date.now() - new Date(updatedAt).getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return 'updated just now';
  if (diffMins < 60) return `updated ${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `updated ${diffHours}h ago`;
  return `updated ${Math.floor(diffHours / 24)}d ago`;
}

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Matches free-text café references (e.g. from chat, possibly misspelled or
 * partial) against the real café list. Exact match, then substring either
 * direction, then token-overlap scoring — deliberately conservative (0.5
 * overlap floor) so a vague/unrelated reference returns null rather than a
 * wrong café's facts being stated as fact.
 */
function findCafeByName(reference: string, cafes: any[]): any | null {
  if (!reference) return null;
  const norm = normalizeName(reference);
  if (!norm) return null;

  const exact = cafes.find((c: any) => normalizeName(c.name) === norm);
  if (exact) return exact;

  const substring = cafes.find((c: any) => {
    const cn = normalizeName(c.name);
    return cn.includes(norm) || norm.includes(cn);
  });
  if (substring) return substring;

  const refTokens = new Set(norm.split(' ').filter(Boolean));
  let best: any = null;
  let bestScore = 0;
  cafes.forEach((c: any) => {
    const cnTokens = normalizeName(c.name).split(' ').filter(Boolean);
    if (cnTokens.length === 0) return;
    const overlap = cnTokens.filter((t) => refTokens.has(t)).length;
    const score = overlap / cnTokens.length;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  });
  return bestScore >= 0.5 ? best : null;
}

const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function timeStrToMinutes(t?: string | null): number | null {
  if (!t || typeof t !== 'string') return null;
  const [hStr, mStr] = t.split(':');
  const h = parseInt(hStr ?? '', 10);
  const m = parseInt(mStr ?? '0', 10);
  if (isNaN(h)) return null;
  return h * 60 + (isNaN(m) ? 0 : m);
}

function formatMinutesAsClock(mins: number): string {
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return m === 0 ? `${h12} ${ampm}` : `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * Edge functions run on Deno's server clock, which is UTC — every café in
 * this app is in Southern California, so `new Date().getDay()/getHours()`
 * silently used the wrong day/time (e.g. reading 7:13 PM UTC as "now" when
 * it was actually 12:13 PM in Irvine, making an open café look closed).
 * This reads the day-of-week and time-of-day as they actually are in the
 * café's timezone instead.
 */
function getNowInCafeTimezone(): { dayOfWeek: number; minutesSinceMidnight: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(new Date());

  let dayOfWeek = 0;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') dayOfWeek = WEEKDAY_INDEX[p.value] ?? 0;
    if (p.type === 'hour') hour = parseInt(p.value, 10) % 24; // midnight can format as "24"
    if (p.type === 'minute') minute = parseInt(p.value, 10);
  }
  return { dayOfWeek, minutesSinceMidnight: hour * 60 + minute };
}

/**
 * Mirrors src/utils/hours.ts's open/closed logic (duplicated here since edge
 * functions deploy standalone and can't import from src/). Returns today's
 * open/closed status plus the full week for a "cafe_lookup" hours answer.
 */
function getCafeHoursSummary(cafeHours: any[]): { todayStatus: string; weekList: string[] } {
  const { dayOfWeek: todayIdx, minutesSinceMidnight: nowMinutes } = getNowInCafeTimezone();

  const weekList = DAYS_OF_WEEK.map((dayName, idx) => {
    const row = cafeHours.find((h: any) => h.day_of_week === idx && h.opening_time && h.closing_time);
    const open = row ? timeStrToMinutes(row.opening_time) : null;
    const close = row ? timeStrToMinutes(row.closing_time) : null;
    if (open == null || close == null) return `${dayName}: Closed`;
    return `${dayName}: ${formatMinutesAsClock(open)} - ${formatMinutesAsClock(close)}`;
  });

  const todayRow = cafeHours.find((h: any) => h.day_of_week === todayIdx && h.opening_time && h.closing_time);
  let todayStatus = 'Closed today';
  const openMin = todayRow ? timeStrToMinutes(todayRow.opening_time) : null;
  const closeMin = todayRow ? timeStrToMinutes(todayRow.closing_time) : null;
  if (openMin != null && closeMin != null) {
    if (nowMinutes >= openMin && nowMinutes < closeMin) {
      todayStatus = `Open now, closes at ${formatMinutesAsClock(closeMin)}`;
    } else if (nowMinutes < openMin) {
      todayStatus = `Closed now, opens at ${formatMinutesAsClock(openMin)} today`;
    } else {
      todayStatus = `Closed now — was open ${formatMinutesAsClock(openMin)}-${formatMinutesAsClock(closeMin)} today`;
    }
  }

  return { todayStatus, weekList };
}

function getDistance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 3958.8;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}
