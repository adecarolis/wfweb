// Which codec a mode id of the table (dvmodes.h, dv-modes.js) is.  Standard
// C++ only, like the codecs: the server and every WebAssembly module of the
// Standalone build compile this file, each with the families it carries.

#include "dvcodec.h"

DvCodec *Dv::createCodec(const std::string &id)
{
#ifndef WFWEB_DV_WITHOUT_RADE
    // "RADE" is what RADE V1 was called on the wire; it is RADE V2 now.
    if (id == "RADEV2" || id == "RADE")
        return createRadeV2Codec();
#endif
#ifndef WFWEB_DV_WITHOUT_VOCODERS
    if (DvCodec *c = createVocoderCodec(id))
        return c;
#endif
    (void)id;
    return nullptr;
}
