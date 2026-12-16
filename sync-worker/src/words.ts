/**
 * Recovery phrase words: 256 short, common, distinct English words (one byte
 * each, so 12 words carry 96 random bits). Never reorder: a phrase is only
 * stored as a hash of its words, but the app may show this list to help typing.
 */
export const WORDS: readonly string[] = [
  "acid", "acorn", "actor", "agent", "album", "alley", "amber", "angle", "ankle", "apple", "apron", "arena", "arrow", "atlas", "attic", "award",
  "bacon", "badge", "baker", "bamboo", "banjo", "barn", "basil", "basin", "beach", "beard", "bench", "berry", "bison", "blade", "blank", "blaze",
  "bloom", "board", "boat", "bonus", "boost", "brain", "brick", "bridge", "brush", "bucket", "bunny", "cabin", "cable", "cactus", "camel", "candy",
  "canoe", "canvas", "cargo", "carpet", "castle", "cedar", "chalk", "chart", "cherry", "chess", "chief", "cider", "cinema", "circle", "clay", "cliff",
  "clock", "cloud", "clover", "coast", "cobra", "cocoa", "comet", "coral", "cotton", "couch", "crane", "crayon", "creek", "crown", "cube", "curry",
  "daisy", "dance", "delta", "denim", "desert", "diary", "dingo", "dolphin", "donkey", "dragon", "drum", "eagle", "earth", "echo", "elbow", "ember",
  "engine", "fable", "falcon", "fancy", "feast", "fern", "ferry", "fiber", "field", "flag", "flame", "flute", "focus", "forest", "fossil", "fox",
  "frost", "fruit", "galaxy", "garden", "garlic", "gecko", "giant", "ginger", "glacier", "globe", "glove", "goat", "grape", "gravel", "guitar", "habit",
  "hammer", "harbor", "harp", "hazel", "helmet", "hero", "honey", "horse", "hotel", "icon", "igloo", "island", "ivory", "jacket", "jaguar", "jelly",
  "jewel", "jungle", "kayak", "kettle", "kiwi", "koala", "ladder", "lagoon", "lake", "lamp", "laser", "lemon", "lens", "lily", "lime", "linen",
  "lion", "lizard", "llama", "lobster", "lotus", "magnet", "mango", "maple", "marble", "meadow", "melon", "metal", "meteor", "mint", "mirror", "monkey",
  "moose", "mosaic", "motor", "muffin", "museum", "nectar", "needle", "nest", "noodle", "nutmeg", "oasis", "ocean", "olive", "onion", "opera", "orbit",
  "orchid", "otter", "owl", "oyster", "paddle", "palace", "panda", "paper", "parrot", "peach", "peanut", "pearl", "pepper", "piano", "pigeon", "pillow",
  "pilot", "planet", "plum", "polar", "pond", "poppy", "puzzle", "quartz", "quilt", "rabbit", "radar", "raven", "reef", "ribbon", "river", "robin",
  "rocket", "saddle", "salmon", "sand", "satin", "scarf", "shell", "silver", "sketch", "sloth", "snail", "spider", "spoon", "squid", "stone", "sugar",
  "summit", "swan", "tablet", "tiger", "timber", "toast", "tomato", "tulip", "tunnel", "turtle", "velvet", "violin", "walnut", "whale", "willow", "zebra",
];
