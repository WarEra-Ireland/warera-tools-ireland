/*
 *  THE GAME'S EMPLOYEE EVENTS
 *  What each answer to an event costs, how it is rolled and what follows, as
 *  the game's own client lists them (build 1798193812325). Its shape is
 *  the game's, so an answer read from the game's open window
 *  (optionDef) can stand in for the one here. EventValues prices them.
 *
 *    CONFIG  the rules every roll goes by
 *    EVENTS  code to { title, options (the game's, each with its English
 *            label), ignored (the answer picked when nobody answers), pair
 *            (two employees), chain (comes only after another) }
 *    of(code), or null for one this table doesn't have yet
 */
const EventTable = (() => {
  const CONFIG = { chance: { min: 5, max: 90 }, critShare: { base: 0.1, gambler: 0.2 }, critFailShare: { base: 0.1, gambler: 0.2 }, check: { skillPerLevel: 2, statPivot: 0, statPerPoint: 4, luckPerPoint: 2, happinessDivisor: 5 }, noPotential: { percent: 15, hours: 72 }, expectationMost: 1.6, retirementDays: 10, demandWorth: 9 };
  const EVENTS = {
    nightShiftTinkerer: { title: 'The night shift tinkerer', ignored: 2, options: [
      { key: 'letFinish', label: 'Let them finish', check: { type: 'standard', base: 45, traitMods: { handy: 10, improviser: -10 } }, outcomes: { success: [{ type: 'toolDurability', amount: 'full' }], crit: [{ type: 'toolDurability', amount: 'full' }, { type: 'production', target: 'self', percent: 20, hours: 48 }], fail: [{ type: 'toolDurability', amount: -30 }] } },
      { key: 'useToolbox', label: 'Hand over a toolbox and do it properly', costs: [{ type: 'item', itemCode: 'toolbox', quantity: 1 }], outcomes: { success: [{ type: 'toolDurability', amount: 'full' }, { type: 'production', target: 'self', percent: 20, hours: 120 }] } },
      { key: 'putBack', label: 'Order the tool put back together', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -3, hours: 48 }] } },
    ] },
    eureka: { title: 'Eureka', ignored: 2, options: [
      { key: 'fundIdea', label: 'Fund the idea', costs: [{ type: 'money', wageDays: 0.75 }], check: { type: 'standard', base: 45, traitMods: { quickStudy: 10 } }, outcomes: { success: [{ type: 'stat', target: 'self', stat: 'production', delta: 1 }], crit: [{ type: 'stat', target: 'self', stat: 'production', delta: 1 }, { type: 'potentialMax', target: 'self', delta: 1 }], fail: [] } },
      { key: 'experiment', label: 'Let them experiment on company time', check: { type: 'standard', base: 60, traitMods: { quickStudy: 10 } }, always: [{ type: 'production', target: 'self', percent: -50, hours: 12 }], outcomes: { success: [{ type: 'specialization', days: 5 }], crit: [{ type: 'specialization', days: 10 }], fail: [] } },
      { key: 'notNow', label: 'Not now' },
    ] },
    onFire: { title: 'On fire', ignored: 1, options: [
      { key: 'letRun', label: 'Let the streak run', check: { type: 'standard', base: 55 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 30, hours: 24 }], crit: [{ type: 'production', target: 'self', percent: 30, hours: 48 }], fail: [{ type: 'production', target: 'self', percent: 15, hours: 24 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }], critFail: [{ type: 'production', target: 'self', percent: 15, hours: 24 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }, { type: 'gainTrait', target: 'self', trait: 'burnout' }] } },
      { key: 'rest', label: 'Send them home to rest', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }] } },
    ] },
    nightClasses: { title: 'Night classes', ignored: 2, options: [
      { key: 'payCourse', label: 'Pay for the course', costs: [{ type: 'money', wageDays: 0.45 }], check: { type: 'standard', base: 55, traitMods: { quickStudy: 10 } }, outcomes: { success: [{ type: 'potentialMax', target: 'self', delta: 1 }], crit: [{ type: 'potentialMax', target: 'self', delta: 2 }], fail: [] } },
      { key: 'teachYourself', label: 'Teach them yourself', costs: [{ type: 'energy', amount: 3 }], check: { type: 'standard', base: 60, traitMods: { quickStudy: 10 } }, outcomes: { success: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }], crit: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }, { type: 'potentialMax', target: 'self', delta: 1 }], fail: [] } },
      { key: 'notNow', label: 'Not now' },
    ] },
    poachingOffer: { title: 'A tempting offer', ignored: 3, options: [
      { key: 'matchIt', label: 'Match the offer', outcomes: { success: [{ type: 'wageExpectation', multiplier: 1.1 }, { type: 'happiness', target: 'self', delta: 15, hours: 120 }] } },
      { key: 'appeal', label: 'Appeal to their loyalty', check: { type: 'standard', base: 40, traitMods: { loyal: 20, flightRisk: -15, greedy: -10 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], crit: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'gainTrait', target: 'self', trait: 'loyal' }], fail: [{ type: 'happiness', target: 'self', delta: -15, hours: 120 }], critFail: [{ type: 'leave', target: 'self', reason: 'poached' }] }, risky: true },
      { key: 'letGo', label: 'Let them go, for a fee', outcomes: { success: [{ type: 'leave', target: 'self', reason: 'poached' }, { type: 'money', wageDays: 5 }] }, risky: true },
      { key: 'sayNothing', label: 'Say nothing', check: { type: 'luck', base: 70 }, always: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }], outcomes: { success: [], fail: [{ type: 'gainTrait', target: 'self', trait: 'flightRisk' }], critFail: [{ type: 'leave', target: 'self', reason: 'poached' }] }, risky: true },
    ] },
    burningOut: { title: 'Running on empty', ignored: 3, options: [
      { key: 'daysOff', label: 'Give them two days off', always: [{ type: 'away', target: 'self', hours: 48 }, { type: 'happiness', target: 'self', delta: 20, hours: 120 }] },
      { key: 'seeDoctor', label: 'Send them to a doctor', requires: { traitsAny: ['burnout'] }, hideWhenLocked: true, costs: [{ type: 'money', wageDays: 3 }], check: { type: 'standard', base: 50 }, always: [{ type: 'away', target: 'self', hours: 24 }], outcomes: { success: [{ type: 'loseTrait', target: 'self', trait: 'burnout' }], fail: [] } },
      { key: 'pushThrough', label: 'Ask them to push through', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 15, hours: 48 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }], critFail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }, { type: 'gainTrait', target: 'self', trait: 'burnout' }] } },
      { key: 'sayNothing', label: 'Say nothing', check: { type: 'luck', base: 70 }, always: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }], outcomes: { success: [], fail: [{ type: 'gainTrait', target: 'self', trait: 'burnout' }] } },
    ] },
    gamblingDebts: { title: 'Gambling debts', ignored: 2, options: [
      { key: 'lend', label: 'Lend the money', costs: [{ type: 'money', wageDays: 3 }], check: { type: 'standard', base: 55 }, outcomes: { success: [{ type: 'refundCost', multiplier: 2 }, { type: 'happiness', target: 'self', delta: 10, hours: 120 }], crit: [{ type: 'refundCost', multiplier: 2.2 }, { type: 'happiness', target: 'self', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }] } },
      { key: 'doubleOrNothing', label: 'Double or nothing: flip a coin with them', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: -20, hours: 120 }] } },
      { key: 'refuse', label: 'Refuse', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    foundToolbox: { title: 'Something in the storeroom', ignored: 1, options: [
      { key: 'keepIt', label: 'Keep it for the company', outcomes: { success: [{ type: 'item', itemCode: 'toolbox', quantity: 1 }, { type: 'happiness', target: 'self', delta: -15, hours: 120 }] } },
      { key: 'letThemKeep', label: 'Let them keep it', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'toolDurability', amount: 'full' }] } },
    ] },
    strayCat: { title: 'A stray cat', ignored: 1, options: [
      { key: 'adopt', label: 'Adopt it', costs: [{ type: 'money', wageDays: 1 }], outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 168 }, { type: 'schedule', code: 'kittens', inHours: 240 }] } },
      { key: 'shoo', label: 'Shoo it away' },
    ] },
    callToArms: { title: 'A call to arms', ignored: 1, options: [
      { key: 'volunteer', label: 'Let them volunteer', check: { type: 'standard', base: 55, traitMods: { patriot: 10 } }, always: [{ type: 'away', target: 'self', hours: 24 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 168 }, { type: 'stat', target: 'self', stat: 'responsibility', delta: 1 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 120 }], critFail: [{ type: 'leave', target: 'self', reason: 'killed' }] }, risky: true },
      { key: 'forbid', label: 'Forbid it', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
    ] },
    letterFromHome: { title: 'A letter from home', ignored: 2, options: [
      { key: 'payTrip', label: 'Pay for a trip home', requires: { traitsAny: ['homesick'] }, hideWhenLocked: true, costs: [{ type: 'money', wageDays: 4 }], check: { type: 'luck', base: 40 }, always: [{ type: 'away', target: 'self', hours: 24 }, { type: 'happiness', target: 'self', delta: 15, hours: 120 }], outcomes: { success: [{ type: 'loseTrait', target: 'self', trait: 'homesick' }], fail: [] } },
      { key: 'promise', label: 'Promise a trip later', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }, { type: 'schedule', code: 'letterFromHomePromise', inHours: 168 }] } },
      { key: 'notNow', label: 'Not now', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
      { key: 'visit', label: 'Pay for a short visit home', costs: [{ type: 'money', wageDays: 0.4 }], always: [{ type: 'away', target: 'self', hours: 24 }, { type: 'happiness', target: 'self', delta: 15, hours: 120 }] },
    ] },
    midlifeCrisis: { title: 'Midlife crisis', ignored: 1, options: [
      { key: 'backIt', label: 'Back the reinvention', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }, { type: 'loseTrait', target: 'self', trait: 'randomNegative' }], crit: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }, { type: 'loseTrait', target: 'self', trait: 'randomNegative' }, { type: 'gainTrait', target: 'self', trait: 'randomPositive' }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 120 }], critFail: [{ type: 'specialization', days: 'reset' }, { type: 'happiness', target: 'self', delta: -10, hours: 120 }] } },
      { key: 'talkOut', label: 'Talk them out of it', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
    ] },
    retirement: { title: 'Time to retire', ignored: 2, options: [
      { key: 'honor', label: 'Honor their career', check: { type: 'luck', base: 70 }, outcomes: { crit: [{ type: 'inheritTrait' }, { type: 'stat', target: 'heir', stat: 'random', delta: 1, free: true }, { type: 'happiness', target: 'coworkers', delta: 10, hours: 120 }, { type: 'leave', target: 'self', reason: 'retired' }], success: [{ type: 'stat', target: 'heir', stat: 'random', delta: 1, free: true }, { type: 'happiness', target: 'coworkers', delta: 10, hours: 120 }, { type: 'leave', target: 'self', reason: 'retired' }], fail: [{ type: 'happiness', target: 'coworkers', delta: 10, hours: 120 }, { type: 'leave', target: 'self', reason: 'retired' }] }, risky: true },
      { key: 'convince', label: 'Convince them to stay {retirementStayYears} more years', costs: [{ type: 'money', wageDays: 0.75 }], check: { type: 'standard', base: 65, traitMods: { loyal: 15 }, agePenalty: { from: 65, perYear: 5 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 168 }], fail: [{ type: 'leave', target: 'self', reason: 'retired' }] }, risky: true },
      { key: 'notNow', label: 'Not now, ask again in {retirementStayYears} years', check: { type: 'luck', base: 70, agePenalty: { from: 65, perYear: 5 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }], fail: [{ type: 'leave', target: 'self', reason: 'retired' }] }, risky: true },
    ] },
    friendshipBlooming: { title: 'A friendship blooming', pair: true, ignored: 1, options: [
      { key: 'encourage', label: 'Encourage it', check: { type: 'standard', base: 35, traitMods: { sociable: 10, comic: 5, loner: -15 } }, outcomes: { success: [{ type: 'relation', trait: 'oldFriends' }], crit: [{ type: 'relation', trait: 'oldFriends' }, { type: 'happiness', target: 'both', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'both', delta: -10, hours: 72 }], critFail: [{ type: 'relation', trait: 'nemesis' }] } },
      { key: 'stayOut', label: 'Stay out of it' },
    ] },
    scuffle: { title: 'A scuffle', pair: true, ignored: 3, options: [
      { key: 'sideWithSelf', label: 'Side with {name}', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'happiness', target: 'partner', delta: -10, hours: 72 }] } },
      { key: 'sideWithPartner', label: 'Side with {partnerName}', outcomes: { success: [{ type: 'happiness', target: 'partner', delta: 10, hours: 72 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'mediate', label: 'Sit them down together', check: { type: 'standard', base: 40, traitMods: { comic: 10, bully: -10 } }, outcomes: { success: [{ type: 'happiness', target: 'both', delta: 5, hours: 72 }], crit: [{ type: 'happiness', target: 'both', delta: 5, hours: 72 }, { type: 'endRelation', trait: 'nemesis' }], fail: [{ type: 'happiness', target: 'both', delta: -10, hours: 72 }] } },
      { key: 'letThem', label: 'Let them sort it out', outcomes: { success: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }] } },
    ] },
    mentorsOffer: { title: 'A mentor’s offer', pair: true, ignored: 1, options: [
      { key: 'accept', label: 'Accept', costs: [{ type: 'energy', amount: 5 }], check: { type: 'standard', base: 60, traitMods: { mentor: 10 }, subject: 'partner' }, always: [{ type: 'production', target: 'self', percent: -15, hours: 24 }], outcomes: { success: [{ type: 'stat', target: 'partner', stat: 'production', delta: 1 }], crit: [{ type: 'stat', target: 'partner', stat: 'production', delta: 1 }, { type: 'potentialMax', target: 'partner', delta: 1 }], fail: [] } },
      { key: 'notNow', label: 'Not now' },
    ] },
    letterFromHomePromise: { title: 'A promise to keep', chain: true, ignored: 1, options: [
      { key: 'keepPromise', label: 'Keep the promise', costs: [{ type: 'money', wageDays: 1.9 }], check: { type: 'luck', base: 30 }, always: [{ type: 'away', target: 'self', hours: 24 }, { type: 'happiness', target: 'self', delta: 20, hours: 168 }], outcomes: { success: [{ type: 'gainTrait', target: 'self', trait: 'loyal' }], fail: [] } },
      { key: 'breakPromise', label: 'Break the promise', check: { type: 'luck', base: 70 }, always: [{ type: 'happiness', target: 'self', delta: -20, hours: 120 }], outcomes: { success: [], fail: [{ type: 'gainTrait', target: 'self', trait: 'flightRisk' }] } },
    ] },
    strangeMood: { title: 'A strange mood', ignored: 1, options: [
      { key: 'giveWorkshop', label: 'Give them the workshop', outcomes: { success: [{ type: 'schedule', code: 'strangeMoodDemand', inHours: 0 }] } },
      { key: 'refuse', label: 'Refuse', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
    ] },
    strangeMoodDemand: { title: 'The demand', chain: true, ignored: 1, options: [
      { key: 'deliver', label: 'Deliver what they ask', costs: [{ type: 'companyGood' }], check: { type: 'standard', base: 70, traitMods: { craftsman: 10, specialist: 10, handy: 5 } }, always: [{ type: 'happiness', target: 'self', delta: 20, hours: 168 }], outcomes: { success: [{ type: 'tool', rarity: 'legendary' }], fail: [{ type: 'tool', rarity: 'epic' }] } },
      { key: 'missed', label: 'Let the deadline pass', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'gainTrait', target: 'self', trait: 'randomNegative' }], fail: [{ type: 'leave', target: 'self', reason: 'unhappy' }] }, risky: true },
    ] },
    impression: { title: 'The impression', ignored: 0, options: [
      { key: 'laughAlong', label: 'Laugh along', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }] } },
      { key: 'doOneBack', label: 'Do an impression of them', check: { type: 'standard', base: 45 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 72 }], crit: [{ type: 'happiness', target: 'company', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'coworkers', delta: -5, hours: 48 }, { type: 'happiness', target: 'self', delta: 5, hours: 72 }] } },
      { key: 'banImpressions', label: 'Ban impressions', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
    ] },
    breakChart: { title: 'The chart', ignored: 2, options: [
      { key: 'pinItUp', label: 'Pin it up', outcomes: { success: [{ type: 'production', target: 'company', percent: 10, hours: 48 }, { type: 'happiness', target: 'coworkers', delta: -10, hours: 72 }] } },
      { key: 'chartTheChart', label: 'Make a chart of their chart-making', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }], fail: [{ type: 'happiness', target: 'self', delta: -15, hours: 72 }] } },
      { key: 'fileAway', label: 'File it away', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    greenGrapes: { title: 'Green grapes only', ignored: 2, options: [
      { key: 'provide', label: 'Provide the grapes', costs: [{ type: 'money', wageDays: 0.55 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'production', target: 'self', percent: 15, hours: 48 }] } },
      { key: 'negotiate', label: 'Negotiate: mixed grapes', check: { type: 'standard', base: 45 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'noGrapes', label: 'No grapes', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -10, hours: 48 }] } },
    ] },
    lockerHoard: { title: 'The locker', ignored: 2, options: [
      { key: 'sellScrap', label: 'Sell the lot for scrap', outcomes: { success: [{ type: 'item', itemCode: 'scraps', quantity: 15 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'searchLockers', label: 'Search the other lockers', check: { type: 'luck', base: 35 }, outcomes: { success: [{ type: 'item', itemCode: 'toolbox', quantity: 1 }], crit: [{ type: 'item', itemCode: 'toolbox', quantity: 2 }], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 48 }] } },
      { key: 'keepChicken', label: 'Let them keep the chicken', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 72 }, { type: 'happiness', target: 'coworkers', delta: 3, hours: 72 }] } },
    ] },
    compliment: { title: 'The compliment', ignored: 3, options: [
      { key: 'sayAgain', label: 'Say it again, slowly', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], fail: [] } },
      { key: 'inWriting', label: 'Put it in writing', costs: [{ type: 'money', wageDays: 0.5 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }] } },
      { key: 'takeBack', label: 'Take it back', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }] } },
      { key: 'letItGo', label: 'Let it go' },
    ] },
    movedChair: { title: 'The chair', ignored: 2, options: [
      { key: 'putBack', label: 'Put it back exactly', check: { type: 'luck', base: 60 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 10, hours: 24 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 48 }] } },
      { key: 'justAChair', label: 'Tell them it is just a chair', check: { type: 'standard', base: 35 }, outcomes: { success: [], crit: [{ type: 'loseTrait', target: 'self', trait: 'creatureOfHabit' }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'leaveIt', label: 'Leave it', outcomes: { success: [{ type: 'production', target: 'self', percent: -10, hours: 24 }] } },
    ] },
    onePersonParty: { title: 'A party of one', ignored: 3, options: [
      { key: 'join', label: 'Join the party', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }, { type: 'happiness', target: 'coworkers', delta: -3, hours: 48 }] } },
      { key: 'rivalParty', label: 'Found a rival party', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: 5, hours: 72 }] } },
      { key: 'banPolitics', label: 'Ban politics at work', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }, { type: 'happiness', target: 'coworkers', delta: 3, hours: 48 }] } },
      { key: 'ignoreLeaflets', label: 'Ignore the leaflets', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    tattoo: { title: 'Spelled wrong', ignored: 2, options: [
      { key: 'loveIt', label: 'Tell them you love it', check: { type: 'standard', base: 55 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 168 }], crit: [{ type: 'happiness', target: 'self', delta: 10, hours: 168 }, { type: 'gainTrait', target: 'self', trait: 'loyal' }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'correction', label: 'Pay for a correction', costs: [{ type: 'money', wageDays: 0.1 }], check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }], fail: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }] } },
      { key: 'sayNothing', label: 'Say nothing' },
    ] },
    workAnniversary: { title: 'Work anniversary', ignored: 2, options: [
      { key: 'party', label: 'Throw a party', costs: [{ type: 'money', wageDays: 0.6 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }, { type: 'happiness', target: 'coworkers', delta: 5, hours: 48 }] } },
      { key: 'shopCake', label: 'Grab whatever cake the shop has left', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'letItPass', label: 'Let it pass', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    coffeeMachine: { title: 'The coffee machine', ignored: 2, options: [
      { key: 'letFix', label: 'Let them fix it', check: { type: 'standard', base: 50, traitMods: { handy: 10, improviser: 10 } }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }], crit: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }, { type: 'production', target: 'company', percent: 10, hours: 24 }], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 48 }], critFail: [{ type: 'happiness', target: 'company', delta: -5, hours: 72 }, { type: 'toolDurability', amount: -20 }] } },
      { key: 'buyNew', label: 'Buy a new one', costs: [{ type: 'money', wageDays: 0.35 }], outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }] } },
      { key: 'water', label: 'Everyone drinks water now', outcomes: { success: [{ type: 'happiness', target: 'company', delta: -3, hours: 48 }] } },
    ] },
    cursedTool: { title: 'A cursed tool', ignored: 2, options: [
      { key: 'oilHinge', label: 'Oil the hinge', check: { type: 'standard', base: 55, traitMods: { handy: 10 } }, outcomes: { success: [{ type: 'toolDurability', amount: 20 }, { type: 'happiness', target: 'self', delta: 5, hours: 48 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'exorcist', label: 'Call an exorcist', costs: [{ type: 'money', wageDays: 0.3 }], check: { type: 'luck', base: 60 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'production', target: 'self', percent: 10, hours: 24 }, { type: 'toolDurability', amount: 'full' }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'notCursed', label: 'It is not cursed', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    moonlighting: { title: 'The mustache', ignored: 2, options: [
      { key: 'confront', label: 'Confront them', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 15, hours: 48 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
      { key: 'undercover', label: 'Go undercover yourself', costs: [{ type: 'money', wageDays: 0.15 }], check: { type: 'luck', base: 35 }, outcomes: { success: [{ type: 'specialization', days: 15 }], crit: [{ type: 'specialization', days: 20 }], fail: [] } },
      { key: 'letSlide', label: 'Let it slide', outcomes: { success: [{ type: 'production', target: 'self', percent: -10, hours: 48 }] } },
    ] },
    lotteryTicket: { title: 'The winning ticket', ignored: 1, options: [
      { key: 'champagne', label: 'Pop the champagne', costs: [{ type: 'money', wageDays: 1 }], check: { type: 'luck', base: 10 }, outcomes: { success: [{ type: 'money', wageDays: 10 }, { type: 'happiness', target: 'coworkers', delta: 10, hours: 120 }, { type: 'leave', target: 'self', reason: 'retired' }], fail: [{ type: 'happiness', target: 'coworkers', delta: 5, hours: 48 }, { type: 'happiness', target: 'self', delta: -5, hours: 48 }] }, risky: true },
      { key: 'checkNumbers', label: 'Check the numbers first', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    generalCoo: { title: 'General Coo', ignored: 0, options: [
      { key: 'acceptCommand', label: 'Accept its command', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 168 }, { type: 'production', target: 'company', percent: -5, hours: 24 }] } },
      { key: 'enlist', label: 'Enlist it', check: { type: 'luck', base: 30 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 168 }, { type: 'production', target: 'company', percent: 5, hours: 48 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'evict', label: 'Evict the General', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'production', target: 'company', percent: 5, hours: 24 }], fail: [{ type: 'away', target: 'self', hours: 12 }] } },
    ] },
    kidAtWork: { title: 'Take your kid to work', ignored: 1, options: [
      { key: 'letHelp', label: 'Let the kid help', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'money', wageDays: 1 }], crit: [{ type: 'money', wageDays: 3 }], fail: [{ type: 'toolDurability', amount: -20 }, { type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'crayons', label: 'Crayons in the corner', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'production', target: 'self', percent: -10, hours: 8 }] } },
    ] },
    jobTitle: { title: 'A new job title', ignored: 2, options: [
      { key: 'grant', label: 'Grant the title', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }, { type: 'schedule', code: 'titleToHead', inHours: 120 }] } },
      { key: 'seniorWorker', label: 'Offer “Senior Worker” instead', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 72 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
      { key: 'no', label: 'No', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    soupDebate: { title: 'The great soup debate', pair: true, ignored: 3, options: [
      { key: 'drink', label: 'Soup is a drink', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'happiness', target: 'partner', delta: -10, hours: 72 }] } },
      { key: 'food', label: 'Soup is food', outcomes: { success: [{ type: 'happiness', target: 'partner', delta: 10, hours: 72 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'banSoup', label: 'Ban soup', check: { type: 'standard', base: 40, traitMods: { sociable: 10, comic: 5 } }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }], crit: [{ type: 'relation', trait: 'oldFriends' }], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 72 }], critFail: [{ type: 'happiness', target: 'company', delta: -5, hours: 72 }, { type: 'relation', trait: 'nemesis' }] } },
      { key: 'stayOut', label: 'Stay out of it', outcomes: { success: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }] } },
    ] },
    crateFort: { title: 'The fort', pair: true, ignored: 2, options: [
      { key: 'keepTrying', label: 'Let {partnerName} keep trying', check: { type: 'standard', base: 40 }, outcomes: { success: [{ type: 'relation', trait: 'oldFriends' }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }], critFail: [{ type: 'relation', trait: 'nemesis' }] } },
      { key: 'backOff', label: 'Tell {partnerName} to back off', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 72 }, { type: 'happiness', target: 'partner', delta: -5, hours: 48 }] } },
      { key: 'stayOut', label: 'Stay out of it' },
    ] },
    officeRomance: { title: 'Checking the inventory', pair: true, ignored: 0, options: [
      { key: 'pretend', label: 'Pretend not to notice', outcomes: { success: [{ type: 'happiness', target: 'both', delta: 5, hours: 72 }] } },
      { key: 'encourage', label: 'Encourage it', check: { type: 'standard', base: 35, traitMods: { sociable: 5 } }, outcomes: { success: [{ type: 'relation', trait: 'sweethearts' }, { type: 'schedule', code: 'romanceTrouble', inHours: 336 }], crit: [{ type: 'relation', trait: 'sweethearts' }, { type: 'happiness', target: 'both', delta: 10, hours: 168 }], fail: [{ type: 'happiness', target: 'both', delta: -5, hours: 72 }] } },
      { key: 'noRomance', label: 'No romance on the clock', outcomes: { success: [{ type: 'happiness', target: 'both', delta: -10, hours: 72 }] } },
    ] },
    titleToHead: { title: 'Supreme Commander', chain: true, ignored: 2, options: [
      { key: 'raise', label: 'Raise the pay to match', outcomes: { success: [{ type: 'wageExpectation', multiplier: 1.1 }, { type: 'happiness', target: 'self', delta: 10, hours: 168 }] } },
      { key: 'everyoneSupreme', label: 'Make everyone a Supreme Commander', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: -15, hours: 120 }] } },
      { key: 'ignoreMemos', label: 'Ignore the memos', check: { type: 'luck', base: 60 }, always: [{ type: 'happiness', target: 'self', delta: -15, hours: 120 }], outcomes: { success: [], fail: [{ type: 'gainTrait', target: 'self', trait: 'flightRisk' }] } },
    ] },
    romanceTrouble: { title: 'Trouble in paradise', pair: true, chain: true, ignored: 1, options: [
      { key: 'dinner', label: 'Pay for a dinner for two', costs: [{ type: 'money', wageDays: 1 }], check: { type: 'standard', base: 60 }, outcomes: { success: [{ type: 'happiness', target: 'both', delta: 10, hours: 168 }], fail: [{ type: 'endRelation', trait: 'sweethearts' }, { type: 'happiness', target: 'both', delta: -10, hours: 72 }] } },
      { key: 'stayOut', label: 'Stay out of it', check: { type: 'luck', base: 50 }, outcomes: { success: [], fail: [{ type: 'endRelation', trait: 'sweethearts' }, { type: 'relation', trait: 'nemesis' }] } },
    ] },
    kittens: { title: 'Kittens', chain: true, ignored: 0, options: [
      { key: 'keepAll', label: 'Keep them all', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 168 }, { type: 'production', target: 'company', percent: -10, hours: 48 }] } },
      { key: 'findHomes', label: 'Find them homes among the staff', check: { type: 'standard', base: 60 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 336 }], crit: [{ type: 'happiness', target: 'company', delta: 10, hours: 336 }], fail: [{ type: 'happiness', target: 'company', delta: 5, hours: 168 }, { type: 'production', target: 'company', percent: -10, hours: 72 }] } },
    ] },
    unionOfOne: { title: 'A union of one', ignored: 3, options: [
      { key: 'negotiate', label: 'Sit down and negotiate', outcomes: { success: [{ type: 'wageExpectation', multiplier: 1.05 }, { type: 'happiness', target: 'self', delta: 10, hours: 120 }] } },
      { key: 'crushIt', label: 'Crush the union', check: { type: 'standard', base: 45, traitMods: { loyal: 15, greedy: -10 } }, outcomes: { success: [], crit: [{ type: 'production', target: 'self', percent: 10, hours: 24 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 120 }], critFail: [{ type: 'happiness', target: 'self', delta: -10, hours: 120 }, { type: 'gainTrait', target: 'self', trait: 'flightRisk' }] } },
      { key: 'joinUnion', label: 'Join the union', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'ignore', label: 'Ignore it', check: { type: 'luck', base: 70 }, always: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }], outcomes: { success: [], fail: [{ type: 'schedule', code: 'unionStrike', inHours: 72 }] } },
    ] },
    lostResignation: { title: 'The lost letter', ignored: 2, options: [
      { key: 'findFirst', label: 'Find it first', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 72 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'askWhy', label: 'Ask them why', check: { type: 'standard', base: 45, traitMods: { loyal: 10, flightRisk: -10 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], crit: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'loseTrait', target: 'self', trait: 'flightRisk' }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
      { key: 'ignore', label: 'Pretend you know nothing', check: { type: 'luck', base: 70 }, always: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }], outcomes: { success: [], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 48 }, { type: 'gainTrait', target: 'self', trait: 'flightRisk' }] } },
    ] },
    safetyInspector: { title: 'The safety inspector', ignored: 2, options: [
      { key: 'payFee', label: 'Pay the “inspection fee”', costs: [{ type: 'money', wageDays: 0.1 }] },
      { key: 'tour', label: 'Have name give the tour', check: { type: 'standard', base: 50 }, outcomes: { success: [], crit: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }], fail: [{ type: 'production', target: 'company', percent: -15, hours: 24 }] } },
      { key: 'ignore', label: 'Pretend nobody is in', outcomes: { success: [{ type: 'production', target: 'company', percent: -15, hours: 48 }] } },
    ] },
    smokingMachine: { title: 'Is that smoke?', ignored: 2, options: [
      { key: 'useToolbox', label: 'Open a toolbox', costs: [{ type: 'item', itemCode: 'toolbox', quantity: 1 }], outcomes: { success: [{ type: 'toolDurability', amount: 'full' }, { type: 'production', target: 'self', percent: 10, hours: 120 }] } },
      { key: 'letHandle', label: 'Let them handle it', check: { type: 'standard', base: 50, traitMods: { handy: 15, improviser: 10, jinx: -15 } }, outcomes: { success: [{ type: 'toolDurability', amount: 20 }], crit: [{ type: 'toolDurability', amount: 'full' }], fail: [{ type: 'toolDurability', amount: -20 }], critFail: [{ type: 'toolDurability', amount: -40 }, { type: 'away', target: 'self', hours: 12 }] } },
      { key: 'ignore', label: 'It has always done that', check: { type: 'luck', base: 60 }, outcomes: { success: [], fail: [{ type: 'toolDurability', amount: -30 }] } },
    ] },
    businessOpportunity: { title: 'A business opportunity', ignored: 2, options: [
      { key: 'shutDown', label: 'Shut it down', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'coworkers', delta: 5, hours: 72 }, { type: 'happiness', target: 'self', delta: -5, hours: 72 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 120 }] } },
      { key: 'invest', label: 'Buy in', costs: [{ type: 'money', wageDays: 2 }], check: { type: 'luck', base: 40 }, always: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], outcomes: { success: [{ type: 'refundCost', multiplier: 1.3 }], crit: [{ type: 'refundCost', multiplier: 2 }], fail: [] } },
      { key: 'letRun', label: 'Let it run', check: { type: 'luck', base: 60 }, always: [{ type: 'happiness', target: 'coworkers', delta: -5, hours: 72 }], outcomes: { success: [], fail: [{ type: 'production', target: 'coworkers', percent: -10, hours: 24 }] } },
    ] },
    airRaid: { title: 'Air raid', ignored: 0, options: [
      { key: 'shelter', label: 'Everyone to the shelter', always: [{ type: 'away', target: 'company', hours: 4 }] },
      { key: 'keepWorking', label: 'Keep working', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'production', target: 'company', percent: 10, hours: 24 }], fail: [{ type: 'happiness', target: 'company', delta: -10, hours: 72 }], critFail: [{ type: 'happiness', target: 'company', delta: -10, hours: 72 }, { type: 'away', target: 'self', hours: 48 }] } },
    ] },
    warRationing: { title: 'Rationing', ignored: 2, options: [
      { key: 'smuggleSpices', label: 'Smuggle in some spices', costs: [{ type: 'money', wageDays: 0.3 }], outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }] } },
      { key: 'speech', label: 'Give a patriotic speech', check: { type: 'standard', base: 45, traitMods: { patriot: 10, nationalist: 5 } }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 72 }] } },
      { key: 'endure', label: 'Eat the beige', outcomes: { success: [{ type: 'happiness', target: 'company', delta: -3, hours: 48 }] } },
    ] },
    enemyLeaflets: { title: 'Leaflets from the sky', ignored: 1, options: [
      { key: 'burn', label: 'Burn them all', check: { type: 'standard', base: 50, traitMods: { patriot: 10 } }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 3, hours: 48 }], fail: [] } },
      { key: 'notepaper', label: 'Use them as notepaper', outcomes: { success: [{ type: 'happiness', target: 'coworkers', delta: 3, hours: 48 }] } },
      { key: 'letRead', label: 'Let them read', check: { type: 'luck', base: 60 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }], fail: [{ type: 'gainTrait', target: 'self', trait: 'flightRisk' }] } },
    ] },
    goldenHour: { title: 'The golden hour', ignored: 0, options: [
      { key: 'letFlow', label: 'Let it flow', outcomes: { success: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }, { type: 'production', target: 'self', percent: 40, hours: 24 }] } },
      { key: 'pushOn', label: 'Ask them for a second shift', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'stat', target: 'self', stat: 'random', delta: 2 }, { type: 'potentialMax', target: 'self', delta: 1 }], crit: [{ type: 'stat', target: 'self', stat: 'random', delta: 2 }, { type: 'potentialMax', target: 'self', delta: 1 }, { type: 'gainTrait', target: 'self', trait: 'randomPositive' }], fail: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }], critFail: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }, { type: 'gainTrait', target: 'self', trait: 'burnout' }] } },
    ] },
    sandwichDiscovery: { title: 'The sandwich', ignored: 2, options: [
      { key: 'fundResearch', label: 'Fund proper research', costs: [{ type: 'money', wageDays: 0.1 }], check: { type: 'standard', base: 45 }, outcomes: { success: [{ type: 'production', target: 'company', percent: 10, hours: 48 }], crit: [{ type: 'production', target: 'company', percent: 10, hours: 72 }], fail: [] } },
      { key: 'keepSandwiches', label: 'Keep feeding it sandwiches', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 15, hours: 24 }], fail: [{ type: 'happiness', target: 'coworkers', delta: -3, hours: 48 }] } },
      { key: 'banSandwiches', label: 'Ban sandwiches near the machine' },
    ] },
    rivalsSecret: { title: 'Overheard at the bar', ignored: 2, options: [
      { key: 'useIt', label: 'Use it', check: { type: 'luck', base: 45 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 20, hours: 48 }], crit: [{ type: 'production', target: 'company', percent: 10, hours: 48 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 72 }] } },
      { key: 'report', label: 'Report the leak to the rival', check: { type: 'standard', base: 50, traitMods: { loyal: 10 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], crit: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'gainTrait', target: 'self', trait: 'loyal' }], fail: [] } },
      { key: 'forget', label: 'Forget you heard it' },
    ] },
    shortcut: { title: 'The shortcut', ignored: 1, options: [
      { key: 'adopt', label: 'Adopt the ramp', check: { type: 'standard', base: 50, traitMods: { handy: 10 } }, outcomes: { success: [{ type: 'specialization', days: 5 }], crit: [{ type: 'specialization', days: 10 }], fail: [{ type: 'toolDurability', amount: -20 }], critFail: [{ type: 'toolDurability', amount: -20 }, { type: 'away', target: 'self', hours: 12 }] } },
      { key: 'ban', label: 'Ban the ramp', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    armNotes: { title: 'Notes on an arm', ignored: 2, options: [
      { key: 'decipher', label: 'Help decipher it', check: { type: 'luck', base: 45 }, outcomes: { success: [{ type: 'specialization', days: 5 }], crit: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'notebook', label: 'Buy them a notebook', costs: [{ type: 'money', wageDays: 0.1 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }] } },
      { key: 'notNow', label: 'Not now' },
    ] },
    hiddenTalent: { title: 'A hidden talent', ignored: 2, options: [
      { key: 'lessons', label: 'Pay for proper lessons', costs: [{ type: 'money', wageDays: 0.25 }], check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }], crit: [{ type: 'stat', target: 'self', stat: 'random', delta: 1 }, { type: 'potentialMax', target: 'self', delta: 1 }], fail: [] } },
      { key: 'hobby', label: 'Let it stay a hobby', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }] } },
      { key: 'notNow', label: 'Not now' },
    ] },
    badHoroscope: { title: 'A bad horoscope', ignored: 2, options: [
      { key: 'dayOff', label: 'Give them the day off', always: [{ type: 'away', target: 'self', hours: 24 }, { type: 'happiness', target: 'self', delta: 5, hours: 72 }] },
      { key: 'betterOne', label: 'Find a better horoscope', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'production', target: 'self', percent: 10, hours: 24 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'makeWork', label: 'Make them work anyway', check: { type: 'luck', base: 60 }, outcomes: { success: [], fail: [{ type: 'toolDurability', amount: -15 }] } },
    ] },
    karaoke: { title: 'Karaoke night', ignored: 2, options: [
      { key: 'allIn', label: 'Everyone sings', costs: [{ type: 'money', wageDays: 0.25 }], check: { type: 'standard', base: 40, traitMods: { comic: 10, sociable: 10, loner: -10 } }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 120 }], crit: [{ type: 'happiness', target: 'company', delta: 10, hours: 120 }, { type: 'money', wageDays: 3 }], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 48 }] } },
      { key: 'sendAlone', label: 'Send them alone', check: { type: 'luck', base: 40 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'withdraw', label: 'Withdraw the company', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    ladders: { title: 'The ladders', ignored: 2, options: [
      { key: 'fortuneTeller', label: 'Call a fortune teller', costs: [{ type: 'money', wageDays: 0.45 }], check: { type: 'luck', base: 35 }, outcomes: { success: [{ type: 'loseTrait', target: 'self', trait: 'jinx' }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'keepAway', label: 'Keep them away from the machines', outcomes: { success: [{ type: 'production', target: 'self', percent: -10, hours: 48 }, { type: 'toolDurability', amount: 10 }] } },
      { key: 'embrace', label: 'Embrace the curse', check: { type: 'luck', base: 60 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 3, hours: 48 }], fail: [{ type: 'toolDurability', amount: -10 }] } },
    ] },
    stuckLift: { title: 'Stuck in the lift', ignored: 3, options: [
      { key: 'pryOpen', label: 'Pry the doors open', check: { type: 'standard', base: 50, traitMods: { handy: 15 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }], fail: [{ type: 'away', target: 'self', hours: 12 }] } },
      { key: 'talkThrough', label: 'Talk them through it', check: { type: 'standard', base: 40, traitMods: { comic: 10 } }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }], crit: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'loseTrait', target: 'self', trait: 'claustrophobe' }], fail: [{ type: 'away', target: 'self', hours: 12 }] } },
      { key: 'technician', label: 'Call a technician', costs: [{ type: 'money', wageDays: 2.75 }], outcomes: { success: [{ type: 'loseTrait', target: 'self', trait: 'claustrophobe' }, { type: 'happiness', target: 'self', delta: 10, hours: 72 }] } },
      { key: 'wait', label: 'Wait for it to restart', always: [{ type: 'away', target: 'self', hours: 12 }, { type: 'happiness', target: 'self', delta: -5, hours: 72 }] },
    ] },
    vanRace: { title: 'The van race', ignored: 2, options: [
      { key: 'bet', label: 'Bet on them', costs: [{ type: 'money', wageDays: 1 }], check: { type: 'luck', base: 45 }, outcomes: { success: [{ type: 'refundCost', multiplier: 3 }], fail: [] } },
      { key: 'cheer', label: 'Cheer from the window', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'production', target: 'self', percent: -10, hours: 12 }] } },
      { key: 'forbid', label: 'Forbid the race', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    warStories: { title: 'War stories', ignored: 2, options: [
      { key: 'listen', label: 'Listen to the whole thing', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'production', target: 'coworkers', percent: -5, hours: 24 }] } },
      { key: 'askEnding', label: 'Ask how it ends', check: { type: 'standard', base: 45 }, outcomes: { success: [{ type: 'happiness', target: 'coworkers', delta: 5, hours: 72 }], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'changeSubject', label: 'Change the subject', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    snackFromHome: { title: 'A taste of home', ignored: 2, options: [
      { key: 'tryIt', label: 'Try it', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }, { type: 'happiness', target: 'coworkers', delta: 5, hours: 72 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'orderMore', label: 'Order a crate for everyone', costs: [{ type: 'money', wageDays: 0.4 }], outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }, { type: 'happiness', target: 'self', delta: 10, hours: 120 }] } },
      { key: 'decline', label: 'Politely decline', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    bootcamp: { title: 'The dawn workout', ignored: 2, options: [
      { key: 'join', label: 'Join in yourself', costs: [{ type: 'energy', amount: 1 }], outcomes: { success: [{ type: 'production', target: 'company', percent: 5, hours: 72 }, { type: 'happiness', target: 'coworkers', delta: -3, hours: 48 }] } },
      { key: 'sponsor', label: 'Sponsor the club', costs: [{ type: 'money', wageDays: 0.3 }], check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }, { type: 'production', target: 'company', percent: 5, hours: 48 }], fail: [{ type: 'away', target: 'self', hours: 12 }] } },
      { key: 'ban', label: 'Ban the club', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    suggestionBox: { title: 'The suggestion box', ignored: 2, options: [
      { key: 'buyChairs', label: 'Buy more chairs', costs: [{ type: 'money', wageDays: 0.7 }], outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 240 }] } },
      { key: 'findGerald', label: "Search Gerald's desk", check: { type: 'luck', base: 35 }, outcomes: { success: [{ type: 'item', itemCode: 'toolbox', quantity: 1 }, { type: 'schedule', code: 'geraldApplies', inHours: 168 }], fail: [{ type: 'happiness', target: 'coworkers', delta: -5, hours: 48 }] } },
      { key: 'burnBox', label: 'Burn the box' },
    ] },
    rubberDucks: { title: 'The ducks', ignored: 0, options: [
      { key: 'returnThem', label: 'Send them back' },
      { key: 'sell', label: 'Sell them to the neighbors', check: { type: 'standard', base: 45 }, outcomes: { success: [{ type: 'money', wageDays: 1 }], crit: [{ type: 'money', wageDays: 2 }], fail: [{ type: 'money', wageDays: 0.5 }] } },
      { key: 'keep', label: 'Keep them', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }, { type: 'production', target: 'company', percent: -5, hours: 24 }] } },
    ] },
    plasticPlant: { title: 'Kevin', ignored: 2, options: [
      { key: 'tellThem', label: 'Tell them Kevin is plastic', check: { type: 'standard', base: 50 }, outcomes: { success: [], fail: [{ type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'buyReal', label: 'Buy a real Kevin', costs: [{ type: 'money', wageDays: 0.5 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 168 }, { type: 'production', target: 'self', percent: 5, hours: 48 }, { type: 'schedule', code: 'plantOvergrown', inHours: 240 }] } },
      { key: 'waterIt', label: 'Water Kevin with them', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 5, hours: 48 }] } },
    ] },
    kittenPosters: { title: 'Hang in there', ignored: 2, options: [
      { key: 'keep', label: 'Keep the posters', outcomes: { success: [{ type: 'production', target: 'company', percent: 5, hours: 48 }, { type: 'happiness', target: 'coworkers', delta: -3, hours: 48 }] } },
      { key: 'commission', label: 'Commission a better one', costs: [{ type: 'money', wageDays: 0.25 }], check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
      { key: 'takeDown', label: 'Take them down', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    birthdayCard: { title: 'The birthday card', ignored: 0, options: [
      { key: 'sign', label: 'Sign it', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 3, hours: 72 }] } },
      { key: 'findOut', label: 'Find out whose it is', check: { type: 'luck', base: 40 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'company', delta: -3, hours: 48 }] } },
      { key: 'party', label: 'Throw a party anyway', costs: [{ type: 'money', wageDays: 0.3 }], outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }] } },
    ] },
    headRub: { title: 'For luck', ignored: 1, options: [
      { key: 'chargeFee', label: 'Charge a fee', outcomes: { success: [{ type: 'money', wageDays: 1 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'letBe', label: 'Let it be', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }, { type: 'production', target: 'self', percent: -10, hours: 24 }] } },
      { key: 'ban', label: 'Ban head rubbing', outcomes: { success: [{ type: 'happiness', target: 'coworkers', delta: -5, hours: 48 }] } },
    ] },
    dumpBag: { title: 'Perfectly good stuff', ignored: 1, options: [
      { key: 'openIt', label: 'Open the bag', check: { type: 'luck', base: 45 }, outcomes: { success: [{ type: 'item', itemCode: 'scraps', quantity: 15 }], crit: [{ type: 'item', itemCode: 'scraps', quantity: 15 }, { type: 'item', itemCode: 'toolbox', quantity: 1 }], fail: [{ type: 'happiness', target: 'company', delta: -5, hours: 48 }] } },
      { key: 'throwOut', label: 'Throw it out', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    recruitersCousin: { title: 'The cousin', ignored: 2, options: [
      { key: 'meet', label: 'Meet the cousin', check: { type: 'luck', base: 40 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }], fail: [{ type: 'away', target: 'self', hours: 12 }] } },
      { key: 'firefighters', label: 'Call the firefighters', costs: [{ type: 'money', wageDays: 0.15 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 120 }] } },
      { key: 'politelyNo', label: 'Politely decline', outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }] } },
    ] },
    thermostatWar: { title: 'The thermostat war', pair: true, ignored: 3, options: [
      { key: 'sideWithSelf', label: 'Side with {name}', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'happiness', target: 'partner', delta: -10, hours: 72 }] } },
      { key: 'sideWithPartner', label: 'Side with {partnerName}', outcomes: { success: [{ type: 'happiness', target: 'partner', delta: 10, hours: 72 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'fakeThermostat', label: 'Install a fake thermostat', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'both', delta: 10, hours: 120 }], fail: [{ type: 'happiness', target: 'both', delta: -10, hours: 72 }], critFail: [{ type: 'happiness', target: 'both', delta: -10, hours: 72 }, { type: 'relation', trait: 'nemesis' }] } },
      { key: 'stayOut', label: 'Stay out of it', outcomes: { success: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }] } },
    ] },
    sameHaircut: { title: 'The haircut', pair: true, ignored: 2, options: [
      { key: 'laugh', label: 'Laugh about it', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'relation', trait: 'oldFriends' }], fail: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }] } },
      { key: 'buyHat', label: 'Buy {name} a hat', costs: [{ type: 'money', wageDays: 2.3 }], outcomes: { success: [{ type: 'relation', trait: 'oldFriends' }] } },
      { key: 'stayOut', label: 'Stay out of it' },
    ] },
    prankWar: { title: 'The prank war', pair: true, ignored: 1, options: [
      { key: 'joinIn', label: 'Join in', check: { type: 'standard', base: 45, traitMods: { comic: 10 } }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 72 }], fail: [{ type: 'production', target: 'company', percent: -10, hours: 24 }] } },
      { key: 'ceasefire', label: 'Call a ceasefire', outcomes: { success: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }] } },
      { key: 'escalate', label: 'Let it escalate', check: { type: 'luck', base: 40 }, outcomes: { success: [{ type: 'relation', trait: 'oldFriends' }], fail: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }], critFail: [{ type: 'relation', trait: 'nemesis' }] } },
    ] },
    lunchThief: { title: 'The lunch thief', pair: true, ignored: 3, options: [
      { key: 'believeSelf', label: 'Believe {name}', outcomes: { success: [{ type: 'happiness', target: 'self', delta: 10, hours: 72 }, { type: 'happiness', target: 'partner', delta: -10, hours: 72 }] } },
      { key: 'believePartner', label: 'Believe {partnerName}', outcomes: { success: [{ type: 'happiness', target: 'partner', delta: 10, hours: 72 }, { type: 'happiness', target: 'self', delta: -10, hours: 72 }] } },
      { key: 'spicyBait', label: 'Leave a very spicy bait lunch', check: { type: 'luck', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 72 }], fail: [{ type: 'away', target: 'self', hours: 6 }] } },
      { key: 'stayOut', label: 'Stay out of it', outcomes: { success: [{ type: 'happiness', target: 'both', delta: -5, hours: 48 }] } },
    ] },
    unionStrike: { title: 'On strike', chain: true, ignored: 2, options: [
      { key: 'meetDemands', label: 'Meet the demands', costs: [{ type: 'money', wageDays: 1.05 }], outcomes: { success: [{ type: 'happiness', target: 'self', delta: 15, hours: 168 }] } },
      { key: 'callBluff', label: 'Call the bluff', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'self', delta: -5, hours: 48 }], fail: [{ type: 'away', target: 'self', hours: 48 }], critFail: [{ type: 'leave', target: 'self', reason: 'unhappy' }] }, risky: true },
      { key: 'waitOut', label: 'Wait it out', always: [{ type: 'away', target: 'self', hours: 24 }, { type: 'happiness', target: 'self', delta: -5, hours: 72 }] },
    ] },
    geraldApplies: { title: 'Gerald', chain: true, ignored: 1, options: [
      { key: 'interview', label: 'Interview him', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }], crit: [{ type: 'happiness', target: 'company', delta: 5, hours: 120 }, { type: 'production', target: 'company', percent: 10, hours: 48 }], fail: [{ type: 'happiness', target: 'company', delta: -3, hours: 48 }] } },
      { key: 'reject', label: 'Reject him' },
    ] },
    plantOvergrown: { title: 'Kevin has grown', chain: true, ignored: 1, options: [
      { key: 'prune', label: 'Prune Kevin', check: { type: 'standard', base: 50 }, outcomes: { success: [{ type: 'happiness', target: 'company', delta: 5, hours: 168 }], fail: [{ type: 'away', target: 'self', hours: 6 }] } },
      { key: 'letGrow', label: 'Let Kevin grow', outcomes: { success: [{ type: 'happiness', target: 'company', delta: 10, hours: 168 }, { type: 'production', target: 'company', percent: -5, hours: 48 }] } },
    ] },
  };
  return { CONFIG, EVENTS, of: code => Object.hasOwn(EVENTS, code) ? EVENTS[code] : null };
})();
if (typeof module !== 'undefined') module.exports = EventTable;
