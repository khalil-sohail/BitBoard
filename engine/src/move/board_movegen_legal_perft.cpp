#include "board.hpp"
#include "move/movegen_attacks.hpp"

std::vector<Move> Board::generateLegalMoves() const {
    std::vector<Move> legal;
    std::vector<Move> pseudo = generatePseudoLegalMoves();
    legal.reserve(pseudo.size());

    for (const Move& mv : pseudo) {
        Board copy = *this;
        copy.makeMove(mv);
        if (!copy.inCheck(m_sideToMove)) {
            legal.push_back(mv);
        }
    }

    return legal;
}

bool Board::hasLegalMove(bool checked) {
    const Color us = m_sideToMove;
    if (!checked) {
        // An unobstructed pawn push cannot uncover check unless the pawn
        // leaves a rank or diagonal through its king. It stays on its file.
        const uint64_t king = getBitboard(us, PieceType::King);
        const uint64_t empty = ~occupancyAll();
        uint64_t mobile = getBitboard(us, PieceType::Pawn) &
                          (us == Color::White ? empty >> 8 : empty << 8);
        if (king && mobile) {
            const int square = MoveGenAttacks::lsbIndex(king);
            const auto rank = RANK_1 << (square / 8 * 8);
            if (mobile & ~rank & ~MoveGenAttacks::bishopAttacks(square, 0)) return true;
        }
    }

    for (const Move& move : generatePseudoLegalMoves()) {
        makeMove(move);
        const bool legal = !inCheck(us);
        undoMove();
        if (legal) return true;
    }
    return false;
}

uint64_t Board::perft(int depth) const {
    if (depth < 0) {
        return 0;
    }
    if (depth == 0) {
        return 1;
    }

    const std::vector<Move> legal = generateLegalMoves();
    if (depth == 1) {
        return static_cast<uint64_t>(legal.size());
    }

    uint64_t nodes = 0;
    for (const Move& mv : legal) {
        Board copy = *this;
        copy.makeMove(mv);
        nodes += copy.perft(depth - 1);
    }
    return nodes;
}
