{
  description = "omp-acp-task-runtime — thin ACP external task runtime reference extension for OMP";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              bun
              nodejs_24
              typescript
              git
            ];

            shellHook = ''
              echo "omp-acp-task-runtime dev shell"
              echo "  bun $(bun --version)  |  node $(node --version)  |  tsc $(tsc --version)"
              echo "  bun install   # dev-only TypeScript types"
              echo "  bun run check # typecheck + fake-ACP tests"
              if [ -n "''${OMP_CORE:-}" ]; then
                echo "  OMP_CORE=$OMP_CORE (read-only core checkout for API comparison)"
              fi
            '';
          };
        }
      );
    };
}
