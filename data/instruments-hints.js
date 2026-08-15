/*
 * This file is part of the esp8266 web interface
 *
 * Copyright (C) 2018 Johannes Huebner <dev@johanneshuebner.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 */

// Optional, best-effort pattern table for instruments.describeParam() to
// fill in a default renderer/semantic/range for a param name -- never a hard
// requirement, every lookup has a generic fallback. Kept separate from
// docstrings.js (exact-name-keyed hand-curated prose) so a fuzzy regex table
// doesn't blur that contract. Patterns are broad/prefix-based since names
// vary across openinverter targets (stm32-sine/FOC, Zombieverter, etc.).
var instrumentHints = [
    // tmpm/tmphs use "tmp", not "temp" -- a plain /temp/i never matches them.
    // minFallback:0 -- a real, meaningful floor (nothing dangerous happens on
    // the cold side the way it does near the real derate ceiling), so there's
    // no need for describeParam()'s value-relative auto-range guess here --
    // confirmed live as producing a misleading "Healthy range" tooltip (a
    // fabricated ~40 degrees at the low end, next to a real device-configured
    // number at the high end).
    { pattern: /te?mp/i,                         semantic: 'temperature',  defaults: { suggestedRenderer: 'gauge', unitFallback: '°C', minFallback: 0 } },
    // minFallback:0 -- Encoder::GetSpeed() (stm32-sine) returns an unsigned
    // magnitude; direction is a separate param (dir/seldir).
    { pattern: /^(speed|rpm)/i,                  semantic: 'speed',        defaults: { suggestedRenderer: 'gauge', unitFallback: 'rpm', minFallback: 0 } },
    { pattern: /soc|charge|battery/i,             semantic: 'percentage',   defaults: { suggestedRenderer: 'centeredbar', minFallback: 0, maxFallback: 100 } },
    // Exact-match, not folded into the current/power pattern below --
    // idcmax/idcmin etc. are config limits, not live readings. unitFallback
    // matters here specifically: the fast loop bypasses the ambient poll
    // that would otherwise supply a param's real unit, and potnom's "%"
    // unit is also what tells describeParam() to use a 0-100 range instead
    // of an auto-ranged guess.
    { pattern: /^idc$/i,     semantic: 'bidirectional', defaults: { suggestedRenderer: 'centeredbar', unitFallback: 'A' } },
    { pattern: /^potnom$/i,  semantic: 'bidirectional', defaults: { suggestedRenderer: 'centeredbar', unitFallback: '%' } },
    // Exact match -- "pot" is a substring of pot2/potmode/potnom/potmin/etc.
    // Raw unsigned accelerator pedal reading (docstrings.js: "4095=max.").
    { pattern: /^pot$/i,     semantic: 'default',       defaults: { suggestedRenderer: 'value', unitFallback: 'dig' } },
    // minFallback:5, not 0 -- no confirmed hard low-side cutoff for battery
    // voltage (see rangeCompanionParams below), and a pack can legitimately
    // sag toward but not to 0V, so a small pragmatic floor beats a
    // meaningless 0V one.
    { pattern: /^udc$/i,     semantic: 'default',       defaults: { suggestedRenderer: 'lineargauge', unitFallback: 'V', minFallback: 5 } },
    { pattern: /power|torque|current/i, semantic: 'bidirectional', defaults: { suggestedRenderer: 'centeredbar' } },
    // 12V aux/accessory battery -- undervoltage is the realistic failure
    // mode, so this gets a hardcoded automotive-12V range instead of the
    // generic auto-range guess (which seeds from the first observed value,
    // making semanticStyles.auxvoltage's zone thresholds meaningless).
    { pattern: /^uaux$/i,                         semantic: 'auxvoltage',   defaults: { suggestedRenderer: 'value', minFallback: 10, maxFallback: 15, unitFallback: 'V' } },
    // regenpreset (vehiclecontrol.cpp) is genuinely 0-100%, never negative.
    // No semantic assigned -- 'percentage' would inherit its "low = danger"
    // zone coloring, wrong for what's an ordinary setting, not a fault.
    { pattern: /^regenpreset$/i,                  semantic: null,           defaults: { suggestedRenderer: 'value', unitFallback: '%', minFallback: 0, maxFallback: 100 } },
    { pattern: /^(dir|seldir|rotordir|opmode|shift)/i, semantic: 'mode',    defaults: { suggestedRenderer: 'state' } },
    // Checked ahead of the fault pattern below -- lasterr shows *which*
    // error (or "None"), not a boolean lamp, but keeps semantic:'fault' so
    // the Value renderer can still flag an active error visually.
    { pattern: /^lasterr$/i, semantic: 'fault', defaults: { suggestedRenderer: 'value' } },
    // Checked before the generic status pattern so e.g. din_ocur matches
    // fault (lit = bad, red), not just the neutral status default.
    { pattern: /ocur|desat|emcystop|bms|fault|error/i, semantic: 'fault', defaults: { suggestedRenderer: 'status' } },
    { pattern: /^(din_|start|cruise|brake)|status/i, semantic: 'status', defaults: { suggestedRenderer: 'status' } },
    { pattern: /^uptime$/i,                       semantic: 'duration',     defaults: { suggestedRenderer: 'value' } },
    { pattern: /^(version|hwver)$/i,              semantic: 'text',         defaults: { suggestedRenderer: 'value' } }
    // No match is a normal outcome, not an error -- extend opportunistically.
];

// Known "same value, renamed across firmware versions" groups, sourced from
// docstrings.js's own "Older firmware name -- newer firmware calls this X"
// notes. describeParam() only consults this when a widget's configured name
// doesn't exist on the connected device -- an actually-present name is never
// second-guessed. Generic, so a layout built against one firmware
// version/variant still works against another that renamed the same value.
var paramAliasGroups = [
    ['dir', 'seldir'],
    ['brknompedal', 'brakeregen'],
    ['brknom', 'regentravel'],
    ['brkmax', 'offthrotregen'],
    ['brkcruise', 'cruiseregen'],
    ['brkrampstr', 'regenrampstr'],
    ['brkout', 'brklightout'],
    ['curkp', 'iqkp'],
    ['fwmargin', 'vlimmargin']
];

// A handful of live spot values (idc, udc, tmpm, tmphs, potnom -- confirmed
// against a live device dump) report no minimum/maximum of their own, but
// this firmware separately exposes a real configured limit for each as its
// own parameter (idcmax/idcmin, udclim, tmpmmax, tmphsmax, throtmax/
// throtmin) -- an actual derating/hard-limit threshold the user configured,
// not a guess. describeParam() prefers these over the value-relative
// auto-range fallback when present -- and, for potnom specifically, over
// the generic "%"-unit shortcut too, which would otherwise force an
// incorrect 0-100 range: confirmed against stm32-sine's throttle.cpp
// (Throttle::CalcThrottle()/RampThrottle()) that potnom is genuinely signed
// (negative during regen/braking) and clamped to throtmin/throtmax, which
// default to -100/100, not 0/100. Keys with no real min (e.g. temperatures
// don't derate on the cold end) simply omit that side.
//
// udc specifically uses udclim, NOT udcmax, for its scale ceiling --
// confirmed via docstrings.js's own status-bitmask enum text ("UdcHigh:
// DC voltage above udcmax" vs. "UdcLim: DC voltage above udclim -- PWM shut
// down"): udcmax/udcmin are a WARNING window (the system keeps running,
// just flags it), while udclim is the actual hard operating ceiling (PWM
// shuts down above it). Using udcmax as the gauge's own max would clip the
// scale at a warning threshold, not the real ceiling -- and would misrender
// a genuinely low pack voltage (which can legitimately read well below
// udcmin, e.g. a deeply discharged pack) as pinned uselessly at the bottom
// of too-narrow a scale. See safeZoneCompanionParams below for where
// udcmin/udcmax actually belong: marking the safe window WITHIN this wider
// scale, not defining the scale itself.
var rangeCompanionParams = {
    idc:    { min: 'idcmin', max: 'idcmax' },
    // udc's floor has no hard-limit param the way udclim is a confirmed hard
    // ceiling (udcmin is a warning threshold, not a shutdown one). minScale
    // gives some headroom below udcmin to show a real undervoltage fault
    // dipping under it, without pinning at the very bottom immediately --
    // 0.5 (half of udcmin) was too generous a margin, though: for a ~300V
    // pack that's a 150V-tall danger band manufactured by this UI heuristic
    // alone, not by anything the firmware reports, and it visually dwarfed
    // the real udcmin-udcmax safe window. 0.85 keeps the same headroom idea
    // at a proportionate size.
    udc:    { min: 'udcmin', minScale: 0.85, max: 'udclim' },
    tmpm:   { max: 'tmpmmax' },
    tmphs:  { max: 'tmphsmax' },
    potnom: { min: 'throtmin', max: 'throtmax' },
    pot:    { min: 'potmin', max: 'potmax' },
    // docstrings.js: "pot2min: value of pot2 when the regen pot is at 0" /
    // "pot2max: ...full-on position."
    pot2:   { min: 'pot2min', max: 'pot2max' },
    // speed ("rpm") is a plain VALUE_ENTRY in param_prj.h -- no min/max of
    // its own. Real ceiling is derived instead: Encoder::GetSpeed() computes
    // 60 * statorFreqHz / respolepairs, and fmax IS that stator frequency.
    speed:  { maxFrom: ['fmax', 'respolepairs'], maxFormula: function(v) { return (60 * v.fmax) / v.respolepairs; } }
};

// Real firmware-configured "safe operating window" boundaries, distinct from
// rangeCompanionParams above (a widget's overall scale). A value outside
// [min,max] here isn't impossible, it's a firmware-flagged warning condition
// (udcmin/udcmax are exactly the thresholds that raise status's UdcLow/
// UdcHigh bits). instruments._zonesFor() prefers these over the generic
// fraction-based semanticStyles table when present.
var safeZoneCompanionParams = {
    udc: { min: 'udcmin', max: 'udcmax' }
};

// Fallback {safeMin, safeMax} for a semantic when there's no firmware
// companion (safeZoneCompanionParams above) and no per-widget override
// (def.params.safeMin/safeMax -- see the Value renderer's configFields).
// Only auxvoltage needs this: uaux has no firmware-exposed threshold of any
// kind (checked -- no uauxmin/max param, no status/fault bit for it
// either), so unlike temperature/speed (which at least have a real
// derate/rev-limit ceiling to anchor to) there's nothing device-reported to
// fall back to at all. 12.0-14.4V is a generic healthy resting-to-charging
// range for a 12V lead-acid pack, not read from the connected device --
// override per-widget if a specific installation's real range differs.
var semanticSafeZoneDefaults = {
    auxvoltage: { safeMin: 12.0, safeMax: 14.4 }
};

// Per-semantic accent color + highlight-zone thresholds for the gauge-family
// renderers -- see instruments.styleFor(). Zones are fractions of the
// widget's own [min,max], not absolute values, since real ranges vary per
// param/device. Unlisted semantics fall back to 'default'.
//
// Each zone tuple's optional 4th element ('safe'/'warning'/'danger') is a
// severity label instruments._zoneSeverity() uses to color a plain Value
// widget's text the same way a gauge's highlight arc does visually;
// gauge-family renderers ignore it (they already show the zone via color).
var semanticStyles = {
    // 2 zones, not 3: tmpm/tmphs's own max IS a real firmware number
    // (tmpmmax/tmphsmax -- "temperature at which power is fully derated to
    // zero", a hard ceiling), so there's a real threshold to anchor danger
    // to. There's no equivalent second, lower "warning" number the firmware
    // reports -- a middle amber tier would just be us inventing a second
    // fabricated split on top of the one already-somewhat-arbitrary 90%
    // margin below the real ceiling.
    temperature:   { accent: '#ff8a3d', zones: [[0, 0.9, 'rgba(31,191,117,.25)', 'safe'], [0.9, 1, 'rgba(255,59,59,.35)', 'danger']] },
    // 2 zones, same reasoning as temperature above: the widget's own max is
    // a real firmware number (fmax -- "at this frequency, rev limiting
    // kicks in"), but there's no second firmware-reported number to anchor
    // a separate warning tier to.
    speed:         { accent: '#00e5ff', zones: [[0, 0.92, 'rgba(31,191,117,.25)', 'safe'], [0.92, 1, 'rgba(255,59,59,.35)', 'danger']] },
    // No firmware-backed threshold at all for either of these (SOC usually
    // isn't even a native stm32-sine value -- typically CAN-mapped in from
    // an external BMS) -- zones:null here on purpose, matching
    // bidirectional/default below. instruments._withEffectiveSafeZone()'s
    // per-widget safeMin/safeMax override (Centered-Bar/Value's
    // configFields) is the only way either gets zone coloring now, rather
    // than a fixed guess applied to every install regardless of their real
    // pack/battery.
    percentage:    { accent: '#00e5ff', zones: null },
    auxvoltage:    { accent: '#00e5ff', zones: null },
    bidirectional: { accent: '#ffb400', zones: null },
    default:       { accent: '#00e5ff', zones: null }
};

var hints = {

    /** @brief best-effort lookup, first match wins.
     * @return the matching {pattern, semantic, defaults} entry, or null if
     * nothing matched -- callers must treat null as "no hint available",
     * not as a failure. */
    lookup: function(name)
    {
        for (var i = 0; i < instrumentHints.length; i++)
        {
            if (instrumentHints[i].pattern.test(name)) return instrumentHints[i];
        }
        return null;
    },

    /** @brief alternate name(s) known to carry the same value on a
     * differently-versioned/named firmware, in no particular preference
     * order -- e.g. ['seldir'] for 'dir'. Empty array if none known. See
     * paramAliasGroups above -- only ever consulted by describeParam() when
     * the originally-requested name doesn't exist on the connected device. */
    aliasesFor: function(name)
    {
        for (var i = 0; i < paramAliasGroups.length; i++)
        {
            var group = paramAliasGroups[i];
            var idx = group.indexOf(name);
            if (idx !== -1) return group.slice(0, idx).concat(group.slice(idx + 1));
        }
        return [];
    },

    /** @brief {min, max} companion param names for a spot value that
     * declares no real minimum/maximum of its own -- see
     * rangeCompanionParams above. Either or both keys may be absent. */
    rangeParamsFor: function(name)
    {
        return rangeCompanionParams[name] || {};
    },

    /** @brief {min, max} companion param names marking a real "safe
     * operating window" WITHIN a widget's overall scale -- see
     * safeZoneCompanionParams above. Either or both keys may be absent. */
    safeZoneParamsFor: function(name)
    {
        return safeZoneCompanionParams[name] || {};
    },

    /** @brief {safeMin, safeMax} fallback for a semantic with no firmware
     * companion of its own -- see semanticSafeZoneDefaults above. null if
     * this semantic has nothing to fall back to. */
    safeZoneDefaultFor: function(semantic)
    {
        return semanticSafeZoneDefaults[semantic] || null;
    }
};
