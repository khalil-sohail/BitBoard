#ifndef APP_APP_OPTIONS_HPP
#define APP_APP_OPTIONS_HPP

#include "board.hpp"

#include <cstdint>
#include <string>
#include <optional>

namespace AppOptions {

enum class ExecutionMode {
    Cli,
    Gui,
    EvalFeatures,
    TimePolicy
};

struct Options {
    ExecutionMode mode = ExecutionMode::Cli;
    Color userColor = Color::White;
    Color aiColor = Color::Black;
    int searchDepth = 4;
    std::optional<size_t> managedHashMiB;
    std::optional<std::uint32_t> bookSeed; // Unset uses the compiled opening profile.
    bool showBoard = true;
    bool showHelp = false;
    std::string bookPath = "./openings";
    std::string message;
};

std::uint32_t randomBookSeed();
Options parseOptions(int argc, char* argv[], std::uint32_t (*drawBookSeed)() = randomBookSeed);

} // namespace AppOptions

#endif
