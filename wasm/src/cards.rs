//! Training cards: the ones the model prices by number (`NUMERIC_CARDS`).

use crate::cfg::{CFG, Rarity};
use serde::Serialize;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stat {
    Production,
    Responsibility,
    Luck,
}

impl Stat {
    pub const ALL: [Stat; 3] = [Stat::Production, Stat::Responsibility, Stat::Luck];
    pub fn of(s: &str) -> Option<Stat> {
        match s {
            "production" => Some(Stat::Production),
            "responsibility" => Some(Stat::Responsibility),
            "luck" => Some(Stat::Luck),
            _ => None,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Stat::Production => "production",
            Stat::Responsibility => "responsibility",
            Stat::Luck => "luck",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "card", rename_all = "camelCase")]
pub enum Card {
    Drill {
        stat: Stat,
        delta: f64,
    },
    /// Lowers the wage expectation by `drop`.
    Negotiation {
        drop: f64,
    },
    /// `gain` more trainings.
    SecondWind {
        gain: f64,
    },
    /// +`delta` to a stat, one training fewer.
    Cram {
        stat: Stat,
        delta: f64,
    },
    /// The next hand isn't common.
    DoubleDown,
    /// +`delta` to a stat, by a chance that Luck raises.
    LongShot {
        stat: Stat,
        delta: f64,
    },
    /// `delta` years younger.
    HealthKick {
        delta: f64,
    },
    /// `delta` points moved from `stat` to `to`.
    Retrain {
        stat: Stat,
        to: Stat,
        delta: f64,
    },
    /// Lowers the wage expectation by `drop`, with a lock.
    LongContract {
        drop: f64,
    },
}

/// The three drills of one size.
const fn drills(delta: f64) -> [Card; 3] {
    [
        Card::Drill { stat: Stat::Production, delta },
        Card::Drill { stat: Stat::Responsibility, delta },
        Card::Drill { stat: Stat::Luck, delta },
    ]
}
const fn negotiation(drop: f64) -> Card {
    Card::Negotiation { drop }
}
const fn second_wind(gain: f64) -> Card {
    Card::SecondWind { gain }
}

const P: Stat = Stat::Production;
const R: Stat = Stat::Responsibility;
const L: Stat = Stat::Luck;
const fn cram(stat: Stat) -> Card {
    Card::Cram { stat, delta: CFG.cards.cram_gain }
}
const fn long_shot(stat: Stat) -> Card {
    Card::LongShot { stat, delta: CFG.cards.long_shot_gain }
}
const fn retrain(stat: Stat, to: Stat) -> Card {
    Card::Retrain { stat, to, delta: CFG.cards.retrain_points }
}

const COMMON: [Card; 18] = {
    let d = drills(1.0);
    [
        d[0],
        d[1],
        d[2],
        negotiation(0.05),
        cram(P),
        cram(R),
        cram(L),
        Card::DoubleDown,
        long_shot(P),
        long_shot(R),
        long_shot(L),
        Card::HealthKick { delta: CFG.cards.health_kick_years },
        retrain(P, R),
        retrain(P, L),
        retrain(R, P),
        retrain(R, L),
        retrain(L, P),
        retrain(L, R),
    ]
};
const UNCOMMON: [Card; 5] = {
    let d = drills(2.0);
    [d[0], d[1], d[2], negotiation(0.10), Card::LongContract { drop: CFG.cards.long_contract_drop }]
};
const RARE: [Card; 2] = [negotiation(0.20), second_wind(2.0)];
const EPIC: [Card; 4] = {
    let d = drills(3.0);
    [d[0], d[1], d[2], second_wind(3.0)]
};
const LEGENDARY: [Card; 4] = {
    let d = drills(4.0);
    [d[0], d[1], d[2], second_wind(4.0)]
};

/// The cards the model prices by number, per rarity (`NUMERIC_CARDS`).
pub const fn numeric_cards(r: Rarity) -> &'static [Card] {
    match r {
        Rarity::Common => &COMMON,
        Rarity::Uncommon => &UNCOMMON,
        Rarity::Rare => &RARE,
        Rarity::Epic => &EPIC,
        Rarity::Legendary => &LEGENDARY,
    }
}
