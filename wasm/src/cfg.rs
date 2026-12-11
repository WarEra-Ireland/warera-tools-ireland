//! The game constants (`CFG`, handed over by `config()`). Numbers come from
//! the game bundle.

use serde::Serialize;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Rarity {
    Common,
    Uncommon,
    Rare,
    Epic,
    Legendary,
}

impl Rarity {
    pub const ALL: [Rarity; 5] =
        [Rarity::Common, Rarity::Uncommon, Rarity::Rare, Rarity::Epic, Rarity::Legendary];
    /// The rarity a code names (`"common"` to `"legendary"`).
    pub fn of(code: &str) -> Option<Rarity> {
        Rarity::ALL.into_iter().find(|r| r.code() == code)
    }
    pub fn code(self) -> &'static str {
        match self {
            Rarity::Common => "common",
            Rarity::Uncommon => "uncommon",
            Rarity::Rare => "rare",
            Rarity::Epic => "epic",
            Rarity::Legendary => "legendary",
        }
    }
}

#[derive(Serialize)]
pub struct RarityWeights {
    pub common: f64,
    pub uncommon: f64,
    pub rare: f64,
    pub epic: f64,
    pub legendary: f64,
}

/// A shift of the rarity odds, per point (Management level or Luck).
#[derive(Serialize)]
pub struct Shift {
    pub uncommon: f64,
    pub rare: f64,
    pub epic: f64,
    pub legendary: f64,
}

/// A whole-number range, both ends included.
#[derive(Clone, Copy, Serialize)]
pub struct Range {
    pub min: f64,
    pub max: f64,
}

/// What a candidate of one rarity is dealt: their stat points (each stat
/// starts at 1, every other point goes to one of the three at random),
/// their potential, and whether their trait can be a negative one.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateTier {
    pub stat_points: Range,
    pub potential: Range,
    pub negative_traits: bool,
}

/// Recruiting: a paid hand deals `candidate_slots` candidates, each at its
/// own rarity, from `weights` moved by the owner's Management
/// (`management_shift` a level, taken from Common).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recruiting {
    pub candidate_slots: f64,
    pub weights: RarityWeights,
    pub management_shift: Shift,
    /// In `Rarity::ALL` order.
    pub tiers: [CandidateTier; 5],
    /// The Management levels a Recruiter's scouted hand is rolled with on
    /// top of the owner's.
    pub recruiter_boost_levels: f64,
}

/// The game constants; `config()` serializes them as the facade's `CFG`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub retire_age: f64,
    pub output_divisor: f64,
    pub wage_floor: f64,
    pub potential_max_cap: f64,
    pub hand_size: f64,
    /// A Wild Card's random stat gain (v0.27.4: 1 -> 2).
    pub wild_card_stat_gain: f64,
    /// Whether the wage is paid on the employee's own traits' flat Production
    /// too. v0.27.4 paid it for a few hours, then the server
    /// went back to base (hired + trained) Production only.
    pub trait_production_paid: bool,
    /// Happiness per point of Responsibility, always on.
    #[serde(rename = "respHappiness")]
    pub responsibility_happiness: f64,
    pub happiness_max: f64,
    /// % bonus, gained 1% a day on one product.
    pub specialization_max: f64,
    /// The lowest a stat goes. The game shows Luck, and finds toolboxes,
    /// rolls Long shot and deals rarity at it, never under this, however far
    /// coworkers' Jinx or Burnout take the sum below it.
    pub min_stat: f64,
    /// The chance per worked hour that an employee finds a toolbox, per
    /// point of Luck. The game has no cap on it.
    pub toolbox_chance_per_luck: f64,
    /// A new tool's durability, and what a worked hour takes off it
    /// (measured on equipped tools; the client config has no figure). The
    /// bonus stays whole until none is left. An hour that banks nothing
    /// (storage full) is taken not to wear the tool: the game says only that
    /// such an hour finds no toolbox, and no data settles it. If it does
    /// wear, a tool in a company left full is worth less than counted.
    pub tool_durability: f64,
    pub tool_wear_per_hour: f64,
    pub rarity_weights: RarityWeights,
    /// Per owner Management level.
    pub management_shift: Shift,
    pub luck_shift: Shift,
    /// Employee tax takes tax² ÷ this happiness, to the hundredth
    /// (`tax_happiness_loss`). Before v0.28.3 it took the tax itself.
    pub tax_penalty_divisor: f64,
    pub recruiting: Recruiting,
    /// The cards of v0.28.6, as the game's settings give them.
    pub cards: CardRules,
}

/// The numbers of the training cards added in v0.28.6.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRules {
    /// Cram: the stat gain, and the potential max it costs.
    pub cram_gain: f64,
    pub cram_potential_cost: f64,
    /// Long shot: the stat gain on a hit, at `long_shot_chance` plus
    /// `long_shot_chance_per_luck` a point of Luck, `long_shot_chance_max`
    /// at most.
    pub long_shot_gain: f64,
    pub long_shot_chance: f64,
    pub long_shot_chance_per_luck: f64,
    pub long_shot_chance_max: f64,
    /// Health kick: the years it takes off, at most `health_kick_max_years`
    /// an employee, offered from above `health_kick_min_age` to below the
    /// retirement age.
    pub health_kick_years: f64,
    pub health_kick_max_years: f64,
    pub health_kick_min_age: f64,
    /// Retrain: the points it moves, leaving at least `retrain_floor`.
    pub retrain_points: f64,
    pub retrain_floor: f64,
    /// Cut corners: the stat gain that comes with its bad trait.
    pub cut_corners_gain: f64,
    /// Study buddy: the gain for each of the two, and the most a coworker
    /// gains this way.
    pub study_buddy_gain: f64,
    pub study_buddy_max: f64,
    /// Long contract: the wage expectation drop, and the days they can't be
    /// moved or fired.
    pub long_contract_drop: f64,
    pub long_contract_days: f64,
}

/// `CFG.traitProductionPaid` as set now (`setTraitProductionPaid`): a
/// switch for the paid rule, off as the game has it.
static TRAIT_PRODUCTION_PAID: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(CFG.trait_production_paid);
pub fn trait_production_paid() -> bool {
    TRAIT_PRODUCTION_PAID.load(std::sync::atomic::Ordering::Relaxed)
}
pub fn set_trait_production_paid(on: bool) {
    TRAIT_PRODUCTION_PAID.store(on, std::sync::atomic::Ordering::Relaxed)
}

pub const CFG: Config = Config {
    retire_age: 65.0,
    output_divisor: 4.0,
    wage_floor: 0.7,
    potential_max_cap: 15.0,
    hand_size: 3.0,
    wild_card_stat_gain: 2.0,
    trait_production_paid: false,
    responsibility_happiness: 3.0,
    happiness_max: 100.0,
    specialization_max: 20.0,
    min_stat: 1.0,
    toolbox_chance_per_luck: 0.001,
    tool_durability: 100.0,
    tool_wear_per_hour: 0.2,
    rarity_weights: RarityWeights {
        common: 55.0,
        uncommon: 25.0,
        rare: 13.0,
        epic: 5.0,
        legendary: 2.0,
    },
    management_shift: Shift { uncommon: 1.0, rare: 0.6, epic: 0.3, legendary: 0.1 },
    luck_shift: Shift { uncommon: 0.5, rare: 0.3, epic: 0.15, legendary: 0.05 },
    tax_penalty_divisor: 60.0,
    recruiting: Recruiting {
        candidate_slots: 3.0,
        weights: RarityWeights {
            common: 55.0,
            uncommon: 25.0,
            rare: 13.0,
            epic: 5.0,
            legendary: 2.0,
        },
        management_shift: Shift { uncommon: 1.0, rare: 0.6, epic: 0.3, legendary: 0.1 },
        tiers: [
            CandidateTier {
                stat_points: Range { min: 5.0, max: 6.0 },
                potential: Range { min: 5.0, max: 8.0 },
                negative_traits: true,
            },
            CandidateTier {
                stat_points: Range { min: 7.0, max: 8.0 },
                potential: Range { min: 5.0, max: 9.0 },
                negative_traits: true,
            },
            CandidateTier {
                stat_points: Range { min: 10.0, max: 11.0 },
                potential: Range { min: 5.0, max: 9.0 },
                negative_traits: false,
            },
            CandidateTier {
                stat_points: Range { min: 13.0, max: 14.0 },
                potential: Range { min: 6.0, max: 9.0 },
                negative_traits: false,
            },
            CandidateTier {
                stat_points: Range { min: 16.0, max: 17.0 },
                potential: Range { min: 6.0, max: 10.0 },
                negative_traits: false,
            },
        ],
        recruiter_boost_levels: 5.0,
    },
    cards: CardRules {
        cram_gain: 3.0,
        cram_potential_cost: 1.0,
        long_shot_gain: 3.0,
        long_shot_chance: 0.30,
        long_shot_chance_per_luck: 0.01,
        long_shot_chance_max: 0.40,
        health_kick_years: 1.0,
        health_kick_max_years: 10.0,
        health_kick_min_age: 18.0,
        retrain_points: 2.0,
        retrain_floor: 1.0,
        cut_corners_gain: 3.0,
        study_buddy_gain: 1.0,
        study_buddy_max: 3.0,
        long_contract_drop: 0.15,
        long_contract_days: 10.0,
    },
};

/// The happiness an employee tax of `tax` % takes from an employee:
/// tax² ÷ `taxPenaltyDivisor`, to the hundredth, as the game rounds it.
pub fn tax_happiness_loss(tax: f64) -> f64 {
    (tax * tax / CFG.tax_penalty_divisor * 100.0).round() / 100.0
}

/// The worked hours a new tool lasts.
pub fn tool_hours() -> f64 {
    CFG.tool_durability / CFG.tool_wear_per_hour
}

/// A tool rarity: how often a toolbox holds it, its bonus, the tool scraps
/// its tool dismantles for, and the steel a craft of it takes.
pub struct ToolRarity {
    /// Its share of toolboxes, %.
    pub share: f64,
    /// The bonus, %: a whole number from `bonus_min` to `bonus_max`, each as
    /// likely.
    pub bonus_min: u32,
    pub bonus_max: u32,
    /// Dismantling gives `base_scrap` tool scraps whatever the tool's state, plus
    /// `bonus_scrap` times the share of its durability left (the game rounds
    /// the sum down).
    pub base_scrap: f64,
    pub bonus_scrap: f64,
    /// The steel a craft of this rarity takes, beside the tool scraps a new
    /// tool dismantles for (`base_scrap + bonus_scrap`).
    pub craft_steel: f64,
}

/// What a toolbox holds, from common to mythic. Its code is any of the tool
/// codes (`pricing::TOOL_CODES`), each as likely; every one is a hammer.
pub const TOOL_RARITIES: [ToolRarity; 6] = [
    ToolRarity {
        share: 35.0,
        bonus_min: 3,
        bonus_max: 6,
        base_scrap: 2.0,
        bonus_scrap: 4.0,
        craft_steel: 1.0,
    },
    ToolRarity {
        share: 37.0,
        bonus_min: 7,
        bonus_max: 12,
        base_scrap: 6.0,
        bonus_scrap: 12.0,
        craft_steel: 2.0,
    },
    ToolRarity {
        share: 20.0,
        bonus_min: 13,
        bonus_max: 20,
        base_scrap: 18.0,
        bonus_scrap: 36.0,
        craft_steel: 4.0,
    },
    ToolRarity {
        share: 6.5,
        bonus_min: 21,
        bonus_max: 30,
        base_scrap: 54.0,
        bonus_scrap: 108.0,
        craft_steel: 8.0,
    },
    ToolRarity {
        share: 1.3,
        bonus_min: 31,
        bonus_max: 45,
        base_scrap: 162.0,
        bonus_scrap: 324.0,
        craft_steel: 16.0,
    },
    ToolRarity {
        share: 0.2,
        bonus_min: 46,
        bonus_max: 65,
        base_scrap: 486.0,
        bonus_scrap: 972.0,
        craft_steel: 32.0,
    },
];

#[cfg(test)]
mod tests {
    use super::tax_happiness_loss;

    #[test]
    fn tax_happiness_loss_rounds_like_the_game() {
        // The game reported -4.82 happiness at 17% employee tax.
        assert_eq!(tax_happiness_loss(17.0), 4.82);
        assert_eq!(tax_happiness_loss(1.0), 0.02);
        assert_eq!(tax_happiness_loss(30.0), 15.0);
        assert_eq!(tax_happiness_loss(0.0), 0.0);
    }
}
