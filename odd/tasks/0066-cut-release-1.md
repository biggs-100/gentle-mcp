# cut-release-1
Base: 0346d1d042f4f92d39c7f7bbcb38858f96ff7699
Mirror: odd/cut-release-1/tasks
Light: yes

## Requirements (verbatim, from the user)
R1 · "Cut release 1.3.0: bump versions and document every change since 1.2.0 in the changelog"

## Done when

## Steps
- [x] T1 · Cut release 1.3.0: bump versions and document every change since 1.2.0 in the changelog   R1 · S1 · tree:4e1873c46574bece103fc0f3ac7b5e2bdaa65e0e

## History
L1 · "Cut release 1.3.0: bump versions and document every change since 1.2.0 in the changelog"
L2 · Post-tag publish workflow failed on Linux: the two 0058 manifest-save failure-injection tests were Windows-only (rename over a read-only file succeeds on POSIX); fixed test-only via a platform-branched helper (backups directory read-only on POSIX), proven locally and under WSL; tag v1.3.0 moved to this docs commit and re-pushed
