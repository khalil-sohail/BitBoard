#include "search/search_internal.hpp"
#include "search/search_see.hpp"
#include "tuning/active_tuning_values.hpp"

namespace {

constexpr const auto& SEARCH_TUNING = Tuning::Generated::VALUES.search;

}

int quiescenceSearch(Board& board, int alpha, int beta, int plyFromRoot) {
    if (SearchInternal::shouldAbortSearch()) {
        return 0;
    }

    qNodes.fetch_add(1, std::memory_order_relaxed);

    const bool inCheck = board.inCheck(board.sideToMove());
    std::vector<Move> moves;
    if (inCheck) {
        moves = board.generateLegalMoves();
        if (moves.empty()) return SearchConstants::terminalScore(true, plyFromRoot);
    } else if (!board.hasLegalMove(false)) {
        return 0;
    }
    if (board.isRepetition()) return 0;

    // Keep scratch arrays and mate distances within the shared search limit.
    // At the boundary a checked side still has to make an evasion.
    if (plyFromRoot >= SearchConstants::MAX_PLY) {
        if (!inCheck) return board.evaluateSideToMove();
        int best = -SearchConstants::INF_SCORE;
        for (const auto& evasion : moves) {
            board.makeMove(evasion);
            const bool checked = board.inCheck(board.sideToMove());
            const int child = !board.hasLegalMove(checked)
                ? SearchConstants::terminalScore(checked, SearchConstants::MAX_PLY)
                : board.isRepetition() ? 0 : board.evaluateSideToMove();
            board.undoMove();
            best = std::max(best, -child);
        }
        return best;
    }

    int standPat = -SearchConstants::INF_SCORE;
    if (!inCheck) {
        standPat = board.evaluateSideToMove();
        if (standPat >= beta) return beta;
        alpha = std::max(alpha, standPat);

        const auto promotionRank = board.sideToMove() == Color::White ? Board::RANK_7 : Board::RANK_2;
        if (board.getBitboard(board.sideToMove(), PieceType::Pawn) & promotionRank) {
            moves = board.generatePseudoLegalMoves();
            std::erase_if(moves, [](const Move& move) { return !move.isCapture && !move.promotion; });
        } else {
            moves = board.generatePseudoLegalCaptures();
        }
    }
    SearchInternal::sortMovesByScore(board, moves, Move{}, plyFromRoot);

    for (const Move& move : moves) {
        if (!inCheck && move.isCapture && !move.promotion) {
            int capturedValue = 0;
            if (move.isEnPassant) {
                capturedValue = SearchInternal::getPieceValue(PieceType::Pawn);
            } else {
                const auto captured = board.pieceAt(move.to);
                if (captured.has_value()) {
                    capturedValue = SearchInternal::getPieceValue(captured->second);
                }
            }

            if (standPat + capturedValue + SEARCH_TUNING.quiescence.deltaMarginCp < alpha) {
                deltaPruneSkips.fetch_add(1, std::memory_order_relaxed);
                continue;
            }

            if (SearchInternal::see(board, move) < 0) {
                continue;
            }
        }

        const Color movedColor = board.sideToMove();
        board.makeMove(move);

        if (!inCheck && board.inCheck(movedColor)) {
            board.undoMove();
            continue;
        }

        const int score = -quiescenceSearch(board, -beta, -alpha, plyFromRoot + 1);
        board.undoMove();

        if (timeAborted.load(std::memory_order_relaxed)) {
            return 0;
        }

        if (score >= beta) {
            return beta;
        }
        if (score > alpha) {
            alpha = score;
        }
    }

    return alpha;
}
