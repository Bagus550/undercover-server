export const RoundPhase = Object.freeze({
  LOBBY: "lobby",
  PLAYER_SETUP: "playerSetup",
  REVEAL: "reveal",
  DISCUSSION: "discussion",
  VOTING: "voting",
  ELIMINATION_REVEAL: "eliminationReveal",
  MR_WHITE_GUESS: "mrWhiteGuess",
  GAME_OVER: "gameOver",
});

export const VoteOutcome = Object.freeze({
  ELIMINATED: "eliminated",
  TIE_SKIP: "tieSkip",
  TIE_REVOTE: "tieRevote",
});

export const Role = Object.freeze({
  CIVILIAN: "civilian",
  UNDERCOVER: "undercover",
  MR_WHITE: "mrWhite",
});
