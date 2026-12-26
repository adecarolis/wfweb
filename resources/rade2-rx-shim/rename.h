/* RADE2-RX's functions under names of their own.
 *
 * RADE2-RX (resources/rade2-rx, N4IP) carries its own version of rade_c's V2
 * receiver, with the same function names, and wfweb links both.  This file
 * is force-included (-include / /FI) ahead of each of its C files, so the
 * submodule stays as its author wrote it.  Its public functions (rx2_*) keep
 * their names.  After a new pin, compare
 *     nm -g --defined-only r2x_*.o
 * with this list: a function that is missing here either does not link
 * (macOS, Windows, WebAssembly) or, on Linux, takes the place of the one in
 * librade.so without a word.  tests/test_rade2rx.py does that comparison.
 */
#define rade_barker_pilots r2x_rade_barker_pilots
#define rade_bpf_init r2x_rade_bpf_init
#define rade_bpf_process r2x_rade_bpf_process
#define rade_bpf_reset r2x_rade_bpf_reset
#define rade_cdot r2x_rade_cdot
#define rade_cmvmul r2x_rade_cmvmul
#define rade_cmvmul_real r2x_rade_cmvmul_real
#define rade_eoo_pilots r2x_rade_eoo_pilots
#define rade_frame_sync r2x_rade_frame_sync
#define rade_rx_v2_clock_offset_ppm r2x_rade_rx_v2_clock_offset_ppm
#define rade_rx_v2_freq_offset r2x_rade_rx_v2_freq_offset
#define rade_rx_v2_get_data_symbol r2x_rade_rx_v2_get_data_symbol
#define rade_rx_v2_init r2x_rade_rx_v2_init
#define rade_rx_v2_mistune r2x_rade_rx_v2_mistune
#define rade_rx_v2_n_features_out r2x_rade_rx_v2_n_features_out
#define rade_rx_v2_nin r2x_rade_rx_v2_nin
#define rade_rx_v2_nin_max r2x_rade_rx_v2_nin_max
#define rade_rx_v2_process r2x_rade_rx_v2_process
#define rade_v2_ofdm_demod_frame r2x_rade_v2_ofdm_demod_frame
#define rade_v2_ofdm_eoo_metric r2x_rade_v2_ofdm_eoo_metric
#define rade_v2_ofdm_get_eoo r2x_rade_v2_ofdm_get_eoo
#define rade_v2_ofdm_init r2x_rade_v2_ofdm_init
#define rade_v2_ofdm_mod_frame r2x_rade_v2_ofdm_mod_frame
#define text_frame r2x_text_frame
#define text_init r2x_text_init
#define voice_close r2x_voice_close
#define voice_frame r2x_voice_frame
#define voice_noise r2x_voice_noise
#define voice_open r2x_voice_open
#define voice_reset r2x_voice_reset
#define voice_restart r2x_voice_restart
#define voice_sync_weights r2x_voice_sync_weights
#define voice_text_weights r2x_voice_text_weights
