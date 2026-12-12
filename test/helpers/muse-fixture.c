// POSIX Firestore integration fixture. No sign-in or network access.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "usage")) {
        puts("Allowance: 75% left");
        return 0;
    }
    const char *id = getenv("HUB_RUN_ID");
    if (!id) return 1;
#if defined(RECORD)
    char cwd[4096];
    FILE *out = fopen("../muse-called.txt", "w");
    if (!out || !getcwd(cwd, sizeof cwd)) return 1;
    fprintf(out, "%s\n", cwd);
    for (int i = 1; i < argc; i++) fprintf(out, "%s\n", argv[i]);
    fclose(out);
    puts("pretend muse ran");
#elif defined(WAIT)
    FILE *out = fopen("started", "a");
    if (!out) return 1;
    fprintf(out, "%s\n", id);
    fclose(out);
    for (int i = 0; i < 300 && access("release", F_OK); i++) usleep(50000);
#else
    char marker[128];
    snprintf(marker, sizeof marker, "%s-started", id);
    if (mkdir(marker, 0700)) return 1;
    usleep(100000);
#endif
    return 0;
}
