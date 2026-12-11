#include <signal.h>
#include <sqlite3.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void park(const char *marker) {
    size_t length = strlen(marker);
    if (write(STDERR_FILENO, marker, length) != (ssize_t)length) _exit(125);
    raise(SIGSTOP);
    _exit(125);
}

static int gated_step(sqlite3_stmt *statement) {
    const char *phase = getenv("TEAMHARNESS_TEST_COMMIT_GATE");
    const char *sql = sqlite3_sql(statement);
    if (!phase || !sql || strcmp(sql, "COMMIT") != 0) return sqlite3_step(statement);
    sqlite3 *database = sqlite3_db_handle(statement);
    if (sqlite3_get_autocommit(database) || sqlite3_total_changes(database) != 2) _exit(124);
    if (strcmp(phase, "before") == 0) park("COMMIT_GATE before changes=2\n");
    int result = sqlite3_step(statement);
    if (strcmp(phase, "after") == 0 && result == SQLITE_DONE && sqlite3_get_autocommit(database)) {
        park("COMMIT_GATE after result=SQLITE_DONE changes=2\n");
    }
    return result;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct {
    int (*replacement)(sqlite3_stmt *);
    int (*original)(sqlite3_stmt *);
} commit_gate = {gated_step, sqlite3_step};
