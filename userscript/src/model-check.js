/*
 *  THE MODEL WORKER'S SELF-CHECK
 *  A made-up roster, small enough to plan in a moment, and a short figure
 *  that stands for a plan. The build plans the roster in Node with the
 *  employee model and keeps the plan's figure; Diagnostics has the worker
 *  plan it again in the player's browser, and the two figures should be
 *  the same.
 */
const ModelCheck = (() => {
  const person = (id, company, more = {}) => ({
    id, name: id, company, age: 30, retireInDays: 30, production: 10, traitProduction: 0, responsibility: 2, luck: 2, trainingBaseLuck: 2, trainingLuck: 2,
    wage: 0.1, negotiationExpectation: 1, potentialMax: 10, potentialLeft: 3, tenure: 50, employedDays: 50, moveAgeHours: Infinity, gender: 'male', nationality: 'IE',
    traits: [], specializations: {}, happiness: [], productionEvents: [], climberRaise: 0, observed: {}, equipped: null, ...more,
  });
  const company = (id, more = {}) => ({
    id, name: id, product: 'grain', type: 'raw', margin: 0.1, bonus: 30, tax: 5, capacity: 3, storage: 3, full: false, disabled: false,
    engineDailyProd: 0, engineBonus: 0, country: 'IE', coreCountry: 'IE', ...more,
  });

  // Three companies with people who would do better elsewhere, a tool in
  // use and a spare one, so the plan has moves and a tool to weigh. A new
  // roster each time: a plan may not change the one it was given.
  function roster() {
    const held = { id: 'equipped:b', holder: 'b', name: 'Forge Hammer +20%', type: 'hammer', tier: 3, bonus: 20, hours: 200 };
    const employees = [
      person('a', 'grain', { production: 14, traits: [{ code: 'loner' }] }),
      person('b', 'grain', { production: 6, gender: 'female', equipped: held }),
      person('c', 'grain', { production: 9, traits: [{ code: 'sociable' }], specializations: { iron: 20 } }),
      person('d', 'iron', { production: 12, age: 52, retireInDays: 12, traits: [{ code: 'laborer' }] }),
      person('e', 'iron', { production: 8, gender: 'female', nationality: 'FR', traits: [{ code: 'comic' }] }),
      person('f', 'bread', { production: 11, traits: [{ code: 'craftsman' }], specializations: { bread: 12 } }),
    ];
    return {
      companies: [company('grain'), company('iron', { product: 'iron', margin: 0.16, bonus: 20 }), company('bread', { product: 'bread', type: 'product', margin: 0.22, capacity: 2 })],
      employees,
      tools: [held, { id: 'spare:1', name: 'Molten Maul +35%', type: 'hammer', tier: 5, bonus: 35, hours: 120 }],
      days: 14, toolboxValue: 0.3, trainingQuota: 1, management: 3, ownerCountry: 'IE', ppValue: 1,
    };
  }

  // FNV-1a over the plan as JSON text, in eight hex digits.
  function figure(plan) {
    const text = JSON.stringify(plan);
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  return { roster, figure };
})();

if (typeof module !== 'undefined') module.exports = ModelCheck;
