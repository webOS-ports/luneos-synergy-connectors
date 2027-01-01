/*
 * Unit tests for teams_video.c: RTP header parsing, receive statistics and the RTCP packets the
 * engine builds or reads. Plain C, no framework:
 *   cc -I.. test_teams_video.c ../teams_video.c && ./a.out
 */
#include "teams_video.h"

#include <stdio.h>
#include <string.h>

static int failures;
#define CHECK(c) do { if (!(c)) { failures++; fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); } } while (0)

static size_t rtp_header(uint8_t *p, uint8_t pt, int marker, uint16_t seq, uint32_t ssrc)
{
    p[0] = 0x80; p[1] = (uint8_t)(pt | (marker ? 0x80 : 0));
    p[2] = (uint8_t)(seq >> 8); p[3] = (uint8_t)seq;
    p[4] = 1; p[5] = 2; p[6] = 3; p[7] = 4;
    p[8] = (uint8_t)(ssrc >> 24); p[9] = (uint8_t)(ssrc >> 16); p[10] = (uint8_t)(ssrc >> 8); p[11] = (uint8_t)ssrc;
    return 12;
}

static uint32_t be32(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
}

static void test_parse(void)
{
    uint8_t p[64];
    TvRtp r;
    rtp_header(p, TV_PT_H264, 1, 7, 8840);
    CHECK(tv_rtp_parse(p, 14, &r) == 0);
    CHECK(r.pt == 107 && r.marker && r.seq == 7 && r.ts == 0x01020304 && r.ssrc == 8840 && r.header_len == 12);
    /* An abs-send-time extension block (one word). */
    p[0] |= 0x10;
    memcpy(p + 12, "\xbe\xde\x00\x01\x12\x01\x02\x03", 8);
    CHECK(tv_rtp_parse(p, 20, &r) == 0 && r.header_len == 20);
    CHECK(tv_rtp_parse(p, 19, &r) == -1);
    CHECK(tv_rtp_parse(p, 15, &r) == -1);
    CHECK(tv_rtp_parse(p, 11, &r) == -1);
    p[0] = 0x40;
    CHECK(tv_rtp_parse(p, 20, &r) == -1);          /* version 1 */
    rtp_header(p, 0, 0, 0, 1);
    p[1] = 201;                                     /* an RR: not RTP */
    CHECK(tv_rtp_parse(p, 12, &r) == -1);
    CHECK(tv_rtp_parse(NULL, 12, &r) == -1);
}

static void test_rr(void)
{
    TvRxStats s;
    uint8_t rr[32];
    memset(&s, 0, sizeof s);
    CHECK(tv_rtcp_build_rr(&s, 1, 0, 0, rr) == 0);  /* nothing received */

    /* 100..109 with 103 and 104 missing: 8 of 10. */
    for (uint16_t q = 100; q < 110; q++)
        if (q != 103 && q != 104)
            tv_rx_stats_update(&s, 8840, q);
    CHECK(tv_rtcp_build_rr(&s, 4242, 0x11223344, 0x10000, rr) == 32);
    CHECK(rr[0] == 0x81 && rr[1] == 201 && rr[2] == 0 && rr[3] == 7);
    CHECK(be32(rr + 4) == 4242 && be32(rr + 8) == 8840);
    CHECK(rr[12] == 51);                            /* 2/10 of 256 */
    CHECK(rr[13] == 0 && rr[14] == 0 && rr[15] == 2);
    CHECK(be32(rr + 16) == 109);
    CHECK(be32(rr + 24) == 0x11223344 && be32(rr + 28) == 0x10000);

    /* The next interval lost nothing; a late duplicate is counted as received. */
    for (uint16_t q = 110; q < 120; q++)
        tv_rx_stats_update(&s, 8840, q);
    tv_rx_stats_update(&s, 8840, 105);
    CHECK(tv_rtcp_build_rr(&s, 4242, 0, 0x10000, rr) == 32);
    CHECK(rr[12] == 0 && rr[15] == 1);              /* cumulative: 20 expected, 19 received */
    CHECK(be32(rr + 28) == 0);                      /* no LSR, so no DLSR */

    /* Wrap: 65534, 65535, 0, 1. */
    memset(&s, 0, sizeof s);
    for (uint32_t q = 65534; q < 65538; q++)
        tv_rx_stats_update(&s, 9, (uint16_t)q);
    CHECK(tv_rtcp_build_rr(&s, 1, 0, 0, rr) == 32 && be32(rr + 16) == 65537 && rr[15] == 0);

    /* A new SSRC starts afresh. */
    tv_rx_stats_update(&s, 10, 500);
    CHECK(tv_rtcp_build_rr(&s, 1, 0, 0, rr) == 32 && be32(rr + 8) == 10 && be32(rr + 16) == 500);
}

static void test_remb(void)
{
    uint8_t b[24];
    CHECK(tv_rtcp_build_remb(4242, 8840, 1500000, b) == 24);
    CHECK(b[0] == 0x8f && b[1] == 206 && b[3] == 5 && be32(b + 4) == 4242 && be32(b + 8) == 0);
    CHECK(memcmp(b + 12, "REMB", 4) == 0 && b[16] == 1 && be32(b + 20) == 8840);
    unsigned exp = b[17] >> 2;
    unsigned long mant = ((unsigned long)(b[17] & 3) << 16) | ((unsigned long)b[18] << 8) | b[19];
    CHECK((mant << exp) <= 1500000 && (mant << exp) > 1500000 - (1ul << exp));
    CHECK(exp == 3);                                /* 1500000 needs 21 bits: shifted by 3 */
    tv_rtcp_build_remb(1, 2, 1000, b);
    CHECK((b[17] >> 2) == 0 && b[19] == (1000 & 0xff) && b[18] == (1000 >> 8));
    CHECK(tv_rtcp_wants_keyframe(b, 24, 8840) == 0);
}

static void test_keyframe_requests(void)
{
    uint8_t pli[12];
    CHECK(tv_rtcp_build_pli(4242, 8840, pli) == 12);
    CHECK(memcmp(pli, "\x81\xce\x00\x02\x00\x00\x10\x92\x00\x00\x22\x88", 12) == 0);
    CHECK(tv_rtcp_wants_keyframe(pli, 12, 8840) == 1);
    CHECK(tv_rtcp_wants_keyframe(pli, 12, 4242) == 0);

    /* Compound RR + PLI, and cut short. */
    TvRxStats s;
    memset(&s, 0, sizeof s);
    tv_rx_stats_update(&s, 8840, 1);
    uint8_t comp[44];
    tv_rtcp_build_rr(&s, 4242, 0, 0, comp);
    memcpy(comp + 32, pli, 12);
    CHECK(tv_rtcp_wants_keyframe(comp, 44, 8840) == 1);
    CHECK(tv_rtcp_wants_keyframe(comp, 43, 8840) == -1);
    CHECK(tv_rtcp_wants_keyframe(comp, 32, 8840) == 0);

    /* FIR with an entry for us. */
    uint8_t fir[20];
    memcpy(fir, "\x84\xce\x00\x04\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x22\x88\x05\x00\x00\x00", 20);
    CHECK(tv_rtcp_wants_keyframe(fir, 20, 8840) == 1);
    CHECK(tv_rtcp_wants_keyframe(fir, 20, 1) == 0);

    uint8_t rtp[12];
    rtp_header(rtp, TV_PT_H264, 0, 1, 8840);
    CHECK(tv_rtcp_wants_keyframe(rtp, 12, 8840) == -1);
}

static void test_sr(void)
{
    /* SR from 8840: NTP 0xAABBCCDD.0x11223344 -> middle 0xCCDD1122. */
    uint8_t sr[28] = { 0x80, 200, 0, 6, 0, 0, 0x22, 0x88, 0xAA, 0xBB, 0xCC, 0xDD, 0x11, 0x22, 0x33, 0x44 };
    uint32_t mid = 0;
    CHECK(tv_rtcp_find_sr(sr, 28, 8840, &mid) == 1 && mid == 0xCCDD1122);
    CHECK(tv_rtcp_find_sr(sr, 28, 0, &mid) == 1);
    CHECK(tv_rtcp_find_sr(sr, 28, 1, &mid) == 0);
    CHECK(tv_rtcp_find_sr(sr, 27, 8840, &mid) == -1);
    uint8_t pli[12];
    tv_rtcp_build_pli(1, 2, pli);
    CHECK(tv_rtcp_find_sr(pli, 12, 0, &mid) == 0);
}

static void test_overdue(void)
{
    const int64_t s = 1000000;
    CHECK(!tv_keyframe_overdue(10 * s, 0, 0, 0));             /* nothing ever arrived */
    CHECK(!tv_keyframe_overdue(10 * s, 10 * s, 10 * s, 0));   /* first packet just now */
    CHECK(tv_keyframe_overdue(11 * s, 11 * s, 10 * s, 0));    /* a second of packets, no picture */
    CHECK(!tv_keyframe_overdue(11 * s, 11 * s, 10 * s, 11 * s - 1)); /* decoding */
    CHECK(tv_keyframe_overdue(13 * s, 13 * s, 10 * s, 12 * s)); /* stalled for a second */
    CHECK(!tv_keyframe_overdue(13 * s, 11 * s, 10 * s, 0));   /* the far side stopped sending */
}

static void test_video_cmd(void)
{
    int on = -1;
    unsigned w = 9, h = 9, k = 9;
    CHECK(tv_parse_video_cmd("VIDEO 1", &on, &w, &h, &k) && on == 1 && !w && !h && !k);
    CHECK(tv_parse_video_cmd("VIDEO 0", &on, &w, &h, &k) && on == 0);
    CHECK(tv_parse_video_cmd("VIDEO 1 176 144 208", &on, &w, &h, &k) && on == 1 && w == 176 && h == 144 && k == 208);
    CHECK(!tv_parse_video_cmd("VIDEO 2", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 1 176 144", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 1 176 144 208x", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 1 177 144 208", &on, &w, &h, &k));   /* odd */
    CHECK(!tv_parse_video_cmd("VIDEO 1 64 64 208", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 1 4000 144 208", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 1 176 144 5000", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 1 176 144 8", &on, &w, &h, &k));
    CHECK(!tv_parse_video_cmd("VIDEO 0 176 144 208", &on, &w, &h, &k));
}

static void test_turn(void)
{
    int t = -1;
    CHECK(tv_parse_turn_cmd("TURN 0", &t) && t == 0);
    CHECK(tv_parse_turn_cmd("TURN 3", &t) && t == 3);
    CHECK(!tv_parse_turn_cmd("TURN 4", &t));
    CHECK(!tv_parse_turn_cmd("TURN 1 ", &t));
    CHECK(!tv_parse_turn_cmd("TURN -1", &t));
    CHECK(!tv_parse_turn_cmd("TURN", &t));
    CHECK(!tv_parse_turn_cmd("TURNS 1", &t));
    {
        int pic = -1;
        uint32_t lo = 0, hi = 0;
        CHECK(tv_parse_vrange_cmd("VRANGE 0 75134 75233", &pic, &lo, &hi) && pic == 0 && lo == 75134 && hi == 75233);
        CHECK(tv_parse_vrange_cmd("VRANGE 3 1 4294967295", &pic, &lo, &hi) && pic == 3 && lo == 1 && hi == 4294967295u);
        CHECK(tv_parse_vrange_cmd("VRANGE 1 7 7", &pic, &lo, &hi) && lo == 7 && hi == 7);
        CHECK(!tv_parse_vrange_cmd("VRANGE 4 1 2", &pic, &lo, &hi));            /* no such picture */
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 0 2", &pic, &lo, &hi));            /* 0 is no SSRC */
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 9 8", &pic, &lo, &hi));            /* backwards */
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 1 4294967296", &pic, &lo, &hi));   /* past 32 bits */
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 1 99999999999999999999", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 1", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 1 2 3", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE 0 1 2 ", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE  0 1 2", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE -1 1 2", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE a 1 2", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGE", &pic, &lo, &hi));
        CHECK(!tv_parse_vrange_cmd("VRANGES 0 1 2", &pic, &lo, &hi));
        CHECK(pic == 1 && lo == 7 && hi == 7);                                  /* a refused line changes nothing */
    }
    {
        const uint32_t none_lo[4] = { 0, 0, 0, 0 }, none_hi[4] = { 0, 0, 0, 0 };
        const uint32_t lo[4] = { 75134, 75234, 0, 75434 }, hi[4] = { 75233, 75333, 0, 75533 };
        CHECK(tv_stream_picture(none_lo, none_hi, 4, 75134) == -2);             /* nothing told: the caller's choice */
        CHECK(tv_stream_picture(lo, hi, 4, 75134) == 0 && tv_stream_picture(lo, hi, 4, 75233) == 0);
        CHECK(tv_stream_picture(lo, hi, 4, 75234) == 1);
        CHECK(tv_stream_picture(lo, hi, 4, 75533) == 3);
        CHECK(tv_stream_picture(lo, hi, 4, 75334) == -1);                       /* the picture with no range */
        CHECK(tv_stream_picture(lo, hi, 4, 75133) == -1 && tv_stream_picture(lo, hi, 4, 75534) == -1);
        CHECK(tv_stream_picture(lo, hi, 4, 0) == -1);
        CHECK(tv_stream_picture(lo, hi, 1, 75234) == -1);                       /* only as many as asked */
    }
    /* the front camera's picture turns the opposite way to the phone (checked on a call) */
    CHECK(!strcmp(tv_send_direction(0), "identity"));
    CHECK(!strcmp(tv_send_direction(1), "90l"));
    CHECK(!strcmp(tv_send_direction(2), "180"));
    CHECK(!strcmp(tv_send_direction(3), "90r"));
}

static void test_send_size(void)
{
    int w, h;
    /* a side turn swaps the size asked for */
    CHECK(tv_send_size(640, 480, 1, &w, &h) == 0 && w == 480 && h == 640);
    CHECK(tv_send_size(352, 288, 1, &w, &h) == 0 && w == 288 && h == 352);
    CHECK(tv_send_size(320, 240, 1, &w, &h) == 0 && w == 240 && h == 320);
    /* QCIF on its side is 144 wide, below the encoder's 160: kept, the picture fitted in */
    CHECK(tv_send_size(176, 144, 1, &w, &h) == 1 && w == 176 && h == 144);
    /* no side turn: as asked, whatever the size */
    CHECK(tv_send_size(176, 144, 0, &w, &h) == 0 && w == 176 && h == 144);
    CHECK(tv_send_size(640, 480, 0, &w, &h) == 0 && w == 640 && h == 480);
    /* exactly the minimum on its side still turns */
    CHECK(tv_send_size(160, 160, 1, &w, &h) == 0 && w == 160 && h == 160);
}

static uint16_t be16(const uint8_t *p) { return (uint16_t)((p[0] << 8) | p[1]); }

static void test_vsr(void)
{
    uint8_t v[TV_VSR_MAX + 4];
    uint32_t msi; unsigned w, h;
    size_t n, i;

    memset(v, 0xAA, sizeof v);
    n = tv_rtcp_build_vsr(0x01020304, 1021, 7, 1, 107, 640, 360, v);
    CHECK(n == 100 && v[100] == 0xAA);                       /* writes its length and no more */
    CHECK(v[0] == (0x80 | 15) && v[1] == 206 && be16(v + 2) == 24);   /* 25 words */
    CHECK(be32(v + 4) == 0x01020304 && be32(v + 8) == 1021);
    CHECK(be16(v + 12) == 1 && be16(v + 14) == 88);          /* VSR, FCI of 20 + 68 */
    CHECK(be32(v + 16) == 1021 && be16(v + 20) == 7 && be16(v + 22) == 0 && v[24] == 0);
    CHECK(v[25] == 0x80 && v[26] == 1 && v[27] == 68 && be32(v + 28) == 0);
    CHECK(v[32] == 107 && v[33] == 1 && v[34] == 0x02 && v[35] == 0x3f);
    CHECK(be16(v + 36) == 640 && be16(v + 38) == 360);
    CHECK(be32(v + 40) == 100000 && be32(v + 44) == 0 && be32(v + 48) == 10000);
    CHECK(be16(v + 52) == 1);
    for (i = 54; i < 72; i++) CHECK(v[i] == 0);              /* the rest of the bit rate histogram */
    CHECK(be32(v + 72) == 0x1f && be16(v + 76) == 1 && be16(v + 78) == 0);
    for (i = 80; i < 96; i++) CHECK(v[i] == 0);              /* quality histogram */
    CHECK(be32(v + 96) == 640u * 360u);

    n = tv_rtcp_build_vsr(9, 5, 8, 0, 107, 320, 240, v);
    CHECK(n == 100 && v[25] == 0 && be16(v + 20) == 8);      /* no keyframe asked */

    memset(v, 0xAA, sizeof v);
    n = tv_rtcp_build_vsr(9, TV_VSR_SOURCE_NONE, 3, 0, 107, 640, 360, v);
    CHECK(n == 32 && v[32] == 0xAA && be16(v + 2) == 7);     /* no entry */
    CHECK(be32(v + 8) == 0xFFFFFFFFu && be32(v + 16) == 0xFFFFFFFFu);
    CHECK(be16(v + 14) == 20 && v[26] == 0 && v[27] == 68);
    n = tv_rtcp_build_vsr(9, TV_VSR_SOURCE_ANY, 3, 0, 107, 640, 360, v);
    CHECK(n == 100 && be32(v + 16) == 0xFFFFFFFEu && v[26] == 1);

    CHECK(tv_parse_vsr_cmd("VSR 1021 640 360", &msi, &w, &h) && msi == 1021 && w == 640 && h == 360);
    CHECK(tv_parse_vsr_cmd("VSR any 320 240", &msi, &w, &h) && msi == TV_VSR_SOURCE_ANY && w == 320);
    CHECK(tv_parse_vsr_cmd("VSR none 1 1", &msi, &w, &h) && msi == TV_VSR_SOURCE_NONE);
    CHECK(!tv_parse_vsr_cmd("VSR 0 640 360", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 4294967295 640 360", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 4294967294 640 360", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR -5 640 360", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 12x 640 360", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 12 640", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 12 640 360 1", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 12 0 360", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VSR 12 640 9000", &msi, &w, &h));
    CHECK(!tv_parse_vsr_cmd("VIDEO 1", &msi, &w, &h) && !tv_parse_vsr_cmd(NULL, &msi, &w, &h));

    CHECK(tv_vsr_due(0, 0));
    CHECK(!tv_vsr_due(1, 189999) && tv_vsr_due(1, 190000) && tv_vsr_due(4, 190000));
    CHECK(!tv_vsr_due(5, 190000) && !tv_vsr_due(5, 2999999) && tv_vsr_due(5, 3000000) && tv_vsr_due(50, 3000000));
}

int main(void)
{
    test_vsr();
    test_video_cmd();
    test_turn();
    test_send_size();
    test_parse();
    test_rr();
    test_remb();
    test_keyframe_requests();
    test_sr();
    test_overdue();
    if (failures) {
        fprintf(stderr, "%d failure(s)\n", failures);
        return 1;
    }
    printf("PASS test_teams_video\n");
    return 0;
}
