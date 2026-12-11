#include <sqlite3.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void gate(const char *marker) {
    size_t size = strlen(marker);
    char release;
    if (write(STDERR_FILENO, marker, size) != (ssize_t)size ||
        read(3, &release, 1) != 1 || release != 'G') _exit(125);
}

static int gated_step(sqlite3_stmt *statement) {
    const char *phase = getenv("TEAMHARNESS_NEW_TASK_TEST_GATE");
    const char *sql = sqlite3_sql(statement);
    if (!phase || !sql || strcmp(sql, "COMMIT") != 0) return sqlite3_step(statement);
    sqlite3 *database = sqlite3_db_handle(statement);
    if (sqlite3_get_autocommit(database) || sqlite3_total_changes(database) == 0) _exit(124);
    if (strcmp(phase, "before") == 0) gate("NEW_TASK_BEFORE_COMMIT\n");
    int result = sqlite3_step(statement);
    if (strcmp(phase, "after") == 0 && result == SQLITE_DONE && sqlite3_get_autocommit(database)) {
        gate("NEW_TASK_AFTER_COMMIT\n");
    }
    return result;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct {
    int (*replacement)(sqlite3_stmt *);
    int (*original)(sqlite3_stmt *);
} commit_gate = {gated_step, sqlite3_step};
