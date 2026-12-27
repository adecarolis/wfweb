# The vocoders' vector dot product for MSVC

`mondrian.c`, `nora.c` and `nora2.c` have a vector `dot()` for GCC and Clang
only; MSVC was left with the scalar loop (Mondrian's receiver: 0.46 s of CPU
per second of audio, 0.21 s with the patch, on an i5-10310U). These two
patches add it for x64 MSVC. They are offered upstream:

- https://github.com/ibelinp/mondrian-vocoder/pull/2
- https://github.com/ibelinp/nora-vocoder/pull/1

The submodules stay unmodified: under MSVC `wfweb.pro` copies the sources to
`vocoder-msvc/` in the build directory and patches the copies. Other builds
do not use any of this. A submodule that already has the change is compiled
as it is; once both pins do, delete this directory and its block in
`wfweb.pro`.
