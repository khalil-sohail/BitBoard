#pragma once

#include "board.hpp"
#include <ostream>
#include <tuple>

// Test-only access to canonical and incremental fields, including EP targets
// that have no effect on the Polyglot key. Ignore container capacity and padding.
struct PositionSnapshot {
    static auto take(const Board& board) {
        std::vector<std::pair<size_t, int>> nulls;
        for (const auto& undo : board.m_nullUndo)
            nulls.emplace_back(undo.historySize, undo.enPassantSquare);
        return std::tuple(board.m_bitboards, board.m_sideToMove, board.m_castlingRights,
                          board.m_enPassantSquare, board.m_mgScore, board.m_egScore,
                          board.m_gamePhase, board.m_hash, board.m_hashHistory,
                          board.m_sanHistory, board.m_undoStack.size(), nulls);
    }

    static void write(std::ostream& out, const Board& board) {
        // These are all the FEN fields owned by Board. The host owns the clocks.
        for (int rank = 7; rank >= 0; --rank) {
            if (rank != 7) out << '/';
            int empty = 0;
            for (int file = 0; file < 8; ++file) {
                const auto piece = board.pieceAt(rank * 8 + file);
                if (!piece) { ++empty; continue; }
                if (empty) out << empty;
                empty = 0;
                out << board.pieceToChar(piece->first, piece->second);
            }
            if (empty) out << empty;
        }
        out << (board.sideToMove() == Color::White ? " w " : " b ");
        if (!board.m_castlingRights) out << '-';
        for (int i = 0; i < 4; ++i)
            if (board.m_castlingRights & (8 >> i)) out << "KQkq"[i];
        out << ' ' << (board.m_enPassantSquare < 0 ? "-" : Board::squareToString(board.m_enPassantSquare))
            << '\t' << board.getHash();
    }
};
