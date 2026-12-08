#ifndef SEARCH_SEARCH_CONSTANTS_HPP
#define SEARCH_SEARCH_CONSTANTS_HPP

namespace SearchConstants {

inline constexpr int INF_SCORE = 1'000'000'000;
inline constexpr int MATE_SCORE = 1'000'000;
inline constexpr int MAX_PLY = 64;

// The first child of a root move has ply zero in this engine.
constexpr int terminalScore(bool checked, int ply) {
    return checked ? -MATE_SCORE + ply : 0;
}

inline int MULTI_PV = 1; // Number of principal variations to report (1 = standard)

} // namespace SearchConstants

#endif
