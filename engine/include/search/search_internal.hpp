#ifndef SEARCH_SEARCH_INTERNAL_HPP
#define SEARCH_SEARCH_INTERNAL_HPP

#include "search.hpp"
#include "search/search_constants.hpp"
#include "search/search_types.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <vector>
#include <optional>
#include <string_view>
#include <span>
#include <limits>

namespace SearchInternal {

using SearchClock = std::chrono::steady_clock;

extern std::array<std::array<Move, 2>, SearchConstants::MAX_PLY> g_killerMoves;
extern std::array<std::array<std::array<int, 64>, 64>, 2> g_historyTable;
extern uint64_t g_nodesSearched;
// Initialize between joined searches, before UCI can dispatch stop or ponderhit.
void initializeRootSearch(long long timeLimitMs, bool useDeadline);
std::pair<Move, Move> searchPreparedRoot(Board& board, int maxDepth, int* outScore,
                                         bool* completedIteration);

extern std::array<std::array<Move, 64>, 64> g_countermoveTable;
extern std::array<Move, SearchConstants::MAX_PLY> g_movesPlayed;

inline constexpr size_t MIB = 1024 * 1024;
// Preserve the historical standalone starting capacity of 2^20 entries.
inline constexpr size_t DEFAULT_HASH_MIB = sizeof(SearchTypes::TTEntry);
inline constexpr size_t MAX_HASH_MIB = std::min(size_t{32768}, static_cast<size_t>(std::numeric_limits<std::ptrdiff_t>::max()) / MIB);

inline constexpr size_t MAX_MANAGED_HASH_MIB = 64;

void clearTT();
std::span<SearchTypes::TTEntry> transpositionTable();
std::optional<size_t> parseHashMiB(std::string_view text);
size_t tableEntries(size_t mib);
using Table = std::vector<SearchTypes::TTEntry>;
using TableFactory = Table (*)(size_t);
bool resizeTT(size_t mib, TableFactory allocate = [](size_t count) { return Table(count); });
void clearKillers();
void clearHistory();
void initLMR();

extern std::array<std::array<int, 64>, 64> LMR_TABLE;

int getPieceValue(PieceType piece);
bool shouldAbortSearch();
bool checkDeadlineBoundary();

int scoreMove(const Board& board, const Move& move, int plyFromRoot);
bool sameMove(const Move& lhs, const Move& rhs);
void sortMovesByScore(const Board& board, std::vector<Move>& moves, Move ttMove, int plyFromRoot);
void prioritizeMove(std::vector<Move>& moves, const Move& preferred);

} // namespace SearchInternal

#endif
