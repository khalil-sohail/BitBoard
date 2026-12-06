NAME =  chess-engine
TEST_NAME = chess-engine-tests

SRCS = $(wildcard src/*.cpp src/app/*.cpp src/eval/*.cpp src/search/*.cpp src/move/*.cpp src/time/*.cpp)
ENGINE_SRCS = src/Board.cpp src/openingBook.cpp src/printers.cpp $(wildcard src/app/*.cpp src/eval/*.cpp src/search/*.cpp src/move/*.cpp src/time/*.cpp)
TUNING_MODEL_SRCS = src/tuning/tuning_validation.cpp
TEST_SRCS = $(ENGINE_SRCS) $(TUNING_MODEL_SRCS) tests.cpp

OBJS = $(addprefix build/,$(SRCS:.cpp=.o))
TEST_OBJS = $(addprefix build/,$(TEST_SRCS:.cpp=.o))

CXX ?= g++

BASE_CXXFLAGS := -Wall -Wextra -I./include -std=c++2b
OPT_FLAGS ?= -O3
ARCH_FLAGS ?= -march=native
RELEASE_FLAGS ?= -flto -DNDEBUG -funroll-loops
TEST_OPT_FLAGS ?=
LDFLAGS ?=
LDLIBS ?= -lpthread

CXXFLAGS = $(BASE_CXXFLAGS) $(OPT_FLAGS) $(ARCH_FLAGS) $(RELEASE_FLAGS)
TEST_CXXFLAGS = $(BASE_CXXFLAGS) $(TEST_OPT_FLAGS) $(ARCH_FLAGS)

RM = rm -rf

all : $(NAME)

export CXX CPPFLAGS CXXFLAGS LDFLAGS LDLIBS TEST_CXXFLAGS
export SRCS TEST_SRCS
.DELETE_ON_ERROR:

build/compile.json: FORCE
	@python3 scripts/build_config.py $@ CXX CPPFLAGS CXXFLAGS

build/link.json: FORCE
	@python3 scripts/build_config.py $@ LDFLAGS LDLIBS SRCS

build/test-link.json: FORCE
	@python3 scripts/build_config.py $@ TEST_CXXFLAGS LDFLAGS LDLIBS TEST_SRCS

WRITE_MANIFEST = python3 scripts/build_config.py manifest $(NAME) $(SRCS)

$(NAME): $(OBJS) build/link.json
	$(CXX) $(CXXFLAGS) $(LDFLAGS) $(OBJS) $(LDLIBS) -o $@
	@$(WRITE_MANIFEST)

all: $(NAME).manifest
$(NAME).manifest: $(NAME) scripts/build_config.py
	@$(WRITE_MANIFEST)

ALL_OBJS := $(sort $(OBJS) $(TEST_OBJS))
# Recompile surviving objects whose compiler dependency files were lost.
MISSING_DEPS := $(filter-out $(wildcard $(ALL_OBJS:.o=.d)),$(ALL_OBJS:.o=.d))
$(MISSING_DEPS:.d=.o): FORCE
-include $(ALL_OBJS:.o=.d)

# Give each translation unit a repeatable GCC LTO seed.
build/%.o: %.cpp build/compile.json Makefile
	@mkdir -p $(@D)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -frandom-seed=$< -MMD -MP -c $< -o $@

clean :
	@$(RM) build $(SRCS:.cpp=.o) $(TEST_SRCS:.cpp=.o)

fclean : clean
	@$(RM) $(NAME) $(TEST_NAME) $(NAME).manifest

re : fclean
	$(MAKE) all

test: $(TEST_NAME) $(NAME)
	./$(TEST_NAME)
	ENGINE=./$(NAME) ./scripts/test_uci_profile_identity.sh
	ENGINE=./$(NAME) bash ./scripts/test_uci_hash.sh
	ENGINE=./$(NAME) bash ./scripts/test_uci_terminal.sh
	ENGINE=./$(NAME) timeout 60s python3 scripts/test_uci_progress.py

tuning-header-test: $(TEST_NAME) $(NAME)
	./$(TEST_NAME)
	ENGINE=./$(NAME) ./scripts/test_uci_profile_identity.sh

$(TEST_NAME): $(TEST_OBJS) build/test-link.json
	$(CXX) $(TEST_CXXFLAGS) $(LDFLAGS) $(TEST_OBJS) $(LDLIBS) -o $(TEST_NAME)

print-config:
	@echo "CXX=$(CXX)"
	@echo "CXXFLAGS=$(CXXFLAGS)"
	@echo "TEST_CXXFLAGS=$(TEST_CXXFLAGS)"
	@echo "LDFLAGS=$(LDFLAGS)"
	@echo "LDLIBS=$(LDLIBS)"

candidate-build:
	@test -n "$(CANDIDATE_HEADER)" || (echo "CANDIDATE_HEADER is required" >&2; exit 2)
	@test -n "$(CANDIDATE_OUTPUT)" || (echo "CANDIDATE_OUTPUT is required" >&2; exit 2)
	@mkdir -p "$(dir $(CANDIDATE_OUTPUT))"
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) -DBITBOARD_TUNING_HEADER='"$(abspath $(CANDIDATE_HEADER))"' $(SRCS) $(LDLIBS) -o "$(CANDIDATE_OUTPUT)"
	@python3 scripts/build_config.py variant "$(CANDIDATE_OUTPUT)" "$(CANDIDATE_HEADER)"

release-build:
	@test -n "$(RELEASE_ID)" || (echo "RELEASE_ID is required" >&2; exit 2)
	@test -n "$(PROFILE_HEADER)" || (echo "PROFILE_HEADER is required" >&2; exit 2)
	@test -n "$(OUTPUT)" || (echo "OUTPUT is required" >&2; exit 2)
	@printf '%s' "$(RELEASE_ID)" | grep -Eq '^[a-z0-9][a-z0-9.-]*$$' || (echo "invalid RELEASE_ID" >&2; exit 2)
	@case "$(RELEASE_ID)" in *..*|*.) echo "invalid RELEASE_ID" >&2; exit 2;; esac
	@case "$(notdir $(OUTPUT))" in *"$(RELEASE_ID)"*) ;; *) echo "OUTPUT executable name must include RELEASE_ID" >&2; exit 2;; esac
	@mkdir -p "$(dir $(OUTPUT))"
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(LDFLAGS) -DBITBOARD_TUNING_HEADER='"$(abspath $(PROFILE_HEADER))"' $(SRCS) $(LDLIBS) -o "$(OUTPUT)"
	@python3 scripts/build_config.py variant "$(OUTPUT)" "$(PROFILE_HEADER)"

.PHONY: FORCE all clean fclean re test tuning-header-test print-config candidate-build release-build
