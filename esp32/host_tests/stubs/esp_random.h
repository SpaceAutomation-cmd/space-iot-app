#pragma once
#include <stdint.h>
inline uint32_t esp_random() { static uint32_t s = 1; s = s * 1103515245u + 12345u; return s; }
